from dataclasses import dataclass
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    RootModel,
)


class RpcError(Exception):
    def __init__(self, code: int, message: str, data: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data

    def payload(self) -> dict[str, Any]:
        return {"code": self.code, "message": str(self), **({"data": self.data} if self.data else {})}


class ToolExecuteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, strict=True)
    args: dict[str, JsonValue] = Field(default_factory=dict)
    call_id: str | None = Field(default=None, min_length=1)


class ConfigReplaceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    config: dict[str, JsonValue]


class CallGetRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    call_id: str = Field(min_length=1, strict=True)


class CancelRequestTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    req_id: str | int


class CancelCallTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    call_id: str = Field(min_length=1, strict=True)


class CallCancelRequest(RootModel[CancelRequestTarget | CancelCallTarget]):
    pass


class RunnerEmptyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RunnerToolSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    description: str = ""
    parameters: dict[str, JsonValue] = Field(default_factory=dict)


class RunnerToolResult(RootModel[JsonValue]):
    pass


class RunnerToolsResult(BaseModel):
    tools: list[RunnerToolSchema]


class RunnerConfigResult(BaseModel):
    ok: Literal[True] = True


class RunnerCallResult(BaseModel):
    call_id: str
    status: Literal["claimed", "completed", "failed", "unknown", "not_found"]
    result: JsonValue = None
    error: str | None = None
    claimed_at: int | float | None = None
    finished_at: int | float | None = None


class RunnerCancelResult(BaseModel):
    ok: bool


class RunnerReadyPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")


@dataclass(frozen=True, slots=True)
class RunnerRpcContract:
    request: type[BaseModel]
    response: type[BaseModel]


RUNNER_CONTRACTS = {
    "tools.execute": RunnerRpcContract(ToolExecuteRequest, RunnerToolResult),
    "tools.list": RunnerRpcContract(RunnerEmptyRequest, RunnerToolsResult),
    "config.replace": RunnerRpcContract(ConfigReplaceRequest, RunnerConfigResult),
    "calls.get": RunnerRpcContract(CallGetRequest, RunnerCallResult),
    "calls.cancel": RunnerRpcContract(CallCancelRequest, RunnerCancelResult),
}

RUNNER_EVENTS = {"runner.ready": RunnerReadyPayload}
