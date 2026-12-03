import inspect
import json
from collections.abc import Callable, Collection, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Literal, get_args

from infrastructure.api_ids import ResourceId
from infrastructure.logger import get_logger
from infrastructure.redact import redact_sensitive_text
from infrastructure.text import tool_error
from pydantic import TypeAdapter, ValidationError
from sqlalchemy.exc import SQLAlchemyError

from runtime.delegation import DelegateAction
from runtime.desktop.connection import MANAGER
from runtime.tools.domains import apply_search_tools_catalog
from runtime.tools.toolsets import disabled_backend_tool_names

logger = get_logger(__name__)

_DESKTOP_TOOLS = ContextVar("desktop_tools", default=True)


def desktop_tools_allowed() -> bool:
    return _DESKTOP_TOOLS.get()


@contextmanager
def without_desktop_tools() -> Iterator[None]:
    """异步留言的模型输入、工具搜索与实际派发共用同一能力范围。"""
    token = _DESKTOP_TOOLS.set(False)
    try:
        yield
    finally:
        _DESKTOP_TOOLS.reset(token)


def schema_name(schema: dict[str, Any]) -> str:
    return schema.get("name", "")


# 服务端注入的运行上下文键：派发入口先从模型参数中剔除同名键，避免模型覆盖身份、配置与作用域。
RESERVED_KEYS = frozenset(
    {
        "user_id",
        "memory_scope",
        "tool_call_id",
        "proactive_turn",
        "user_messages",
        "llm_config",
        "user_settings",
        "scene_turn",
        "outfit_turn",
        "media_turn",
        "quote_selection",
        "system_preset_id",
        "scope",
        "source_kind",
        "source_refs",
        "content_version",
        "parent_session_id",
        "excluded_tool_names",
        "skill_scope",
    }
)

# 判定只读进程级配置，与调用用户无关。
AvailabilityCheck = Callable[[], bool]
ToolLocation = Literal["backend", "memory", "runner"]


def _argument_problem(name: str, schema: dict[str, Any], args: dict[str, Any]) -> str | None:
    """按工具自己的 schema 核对必填参数，以及 schema 声明 additionalProperties=false 时的多余参数；说明可直接用于修正调用。

    可空只表示值可为 null；必填键缺失一律报 missing required，缺键与显式 null 不混同。
    """
    parameters = schema.get("parameters") or {}
    properties = parameters.get("properties") or {}
    required = parameters.get("required") or []

    problems = []
    if missing := [key for key in required if key not in args]:
        problems.append("missing required parameter " + ", ".join(missing))
    if parameters.get("additionalProperties") is False and (unknown := [key for key in args if key not in properties]):
        problems.append("unknown parameter " + ", ".join(unknown))
    if not problems:
        return None
    accepted = ", ".join(key + (" (required)" if key in required else "") for key in properties)
    return f"Invalid arguments for {name}: {'; '.join(problems)}. Accepted parameters: {accepted}."


@dataclass(frozen=True)
class _BackendTool:
    schema: dict[str, Any]
    func: Callable[..., Any]
    availability_check: AvailabilityCheck | None
    resource_arguments: dict[str, TypeAdapter]


def _resource_annotation(annotation: Any) -> bool:
    return annotation == ResourceId or any(_resource_annotation(item) for item in get_args(annotation))


class ToolsRegistry:
    """三个桶：backend（进程内函数）、memory（由 NativeMemory 派发，只存 schema）、runner（按用户同步的本机工具）。"""

    def __init__(self) -> None:
        self._backend_tools: dict[str, _BackendTool] = {}
        self._memory_tools: dict[str, dict[str, Any]] = {}
        self._runner_tools: dict[int, dict[str, dict[str, Any]]] = {}

    def register(
        self, schema: dict[str, Any], func: Callable[..., Any], availability_check: AvailabilityCheck | None = None
    ) -> None:
        """按 ``schema["name"]`` 添加或替换 backend 工具；重复注册幂等。"""
        schema = deepcopy(schema)
        properties = schema.get("parameters", {}).get("properties", {})
        adapters = {}
        for name, parameter in inspect.signature(func).parameters.items():
            if name not in properties or not _resource_annotation(parameter.annotation):
                continue
            adapter = TypeAdapter(parameter.annotation)
            adapters[name] = adapter
            metadata = {
                key: value
                for key, value in properties[name].items()
                if key
                not in {
                    "type",
                    "anyOf",
                    "oneOf",
                    "minimum",
                    "maximum",
                    "exclusiveMinimum",
                    "exclusiveMaximum",
                    "pattern",
                }
            }
            properties[name] = {**metadata, **adapter.json_schema()}
        self._backend_tools[schema["name"]] = _BackendTool(schema, func, availability_check, adapters)

    def register_memory(self, schema: dict[str, Any]) -> None:
        self._memory_tools[schema["name"]] = schema

    def update_runner_tools(self, user_id: int, schemas: list[dict[str, Any]]) -> None:
        self._runner_tools[user_id] = {schema_name(schema): schema for schema in schemas}
        logger.info("Updated runner tools", extra={"user_id": user_id, "schema_count": len(schemas)})

    def clear_runner_tools(self, user_id: int) -> None:
        if self._runner_tools.pop(user_id, None) is not None:
            logger.info("Cleared runner tools", extra={"user_id": user_id})

    def has_runner_tools(self, user_id: int) -> bool:
        return MANAGER.is_connected(user_id) and bool(self._runner_tools.get(user_id))

    def get_all_schemas(
        self, user_id: int, user_settings: dict[str, Any], exclude: Collection[str] = frozenset()
    ) -> list[dict[str, Any]]:
        # 谓词抛错则隐藏该工具（fail-closed），避免一个 bug 把整次调用拖到 500。toolsets.disabled 对 backend/memory 桶生效；runner 桶在客户端 tools.list 源头已按同一键过滤
        disabled = disabled_backend_tool_names(user_settings)
        schemas: list[dict[str, Any]] = []
        for name, tool in self._backend_tools.items():
            if name in disabled:
                continue
            try:
                if tool.availability_check is None or tool.availability_check():
                    schemas.append(tool.schema)
            except Exception as e:
                logger.warning("availability_check raised; hiding tool", extra={"tool_name": name, "error_msg": str(e)})
        schemas.extend(schema for name, schema in self._memory_tools.items() if name not in disabled)
        if desktop_tools_allowed() and MANAGER.is_connected(user_id):
            schemas.extend(self._runner_tools.get(user_id, {}).values())
        # exclude 先收窄再装饰目录；调用方再收窄集合时需自行重装饰。
        return apply_search_tools_catalog([schema for schema in schemas if schema_name(schema) not in exclude])

    def _lookup(self, user_id: int, tool_name: str) -> tuple[ToolLocation, dict[str, Any]] | None:
        if (tool := self._backend_tools.get(tool_name)) is not None:
            return "backend", tool.schema
        if (schema := self._memory_tools.get(tool_name)) is not None:
            return "memory", schema
        if desktop_tools_allowed() and (schema := self._runner_tools.get(user_id, {}).get(tool_name)) is not None:
            return "runner", schema
        return None

    def get_schema(self, user_id: int, tool_name: str) -> dict[str, Any] | None:
        return found[1] if (found := self._lookup(user_id, tool_name)) else None

    def get_location(self, user_id: int, tool_name: str) -> ToolLocation | Literal["unknown"]:
        return found[0] if (found := self._lookup(user_id, tool_name)) else "unknown"

    async def execute_backend_tool(self, name: str, args: dict[str, Any], **context: Any) -> str | DelegateAction:
        """``args`` 须已剔除 RESERVED_KEYS；注入的 ``context`` 覆盖同名参数。"""
        tool = self._backend_tools.get(name)
        if tool is None:
            return tool_error(f"Tool {name} not found in backend registry.")
        if (problem := _argument_problem(name, tool.schema, args)) is not None:
            return tool_error(problem)
        try:
            args = {
                key: tool.resource_arguments[key].validate_python(value) if key in tool.resource_arguments else value
                for key, value in args.items()
            }
        except ValidationError:
            return tool_error(
                f"Invalid resource identifier for {name}: use a positive decimal string from the previous tool result."
            )
        try:
            result = tool.func(**{**args, **context})
            if inspect.isawaitable(result):
                result = await result
        except SQLAlchemyError:
            # 语句与参数只进服务端日志，不作为工具结果交给模型
            logger.exception("Database error executing backend tool", extra={"tool_name": name})
            return tool_error(f"Tool {name} failed because of a temporary storage error.")
        except OSError:
            logger.exception("Operating system error executing backend tool", extra={"tool_name": name})
            return tool_error(
                f"Tool {name} did not complete because of an operating system or connection error. Check any work already started before repeating it."
            )
        except Exception as e:
            logger.exception("Error executing backend tool", extra={"tool_name": name})
            return tool_error(redact_sensitive_text(str(e)))

        # DelegateAction 是控制动作不是结果，原样交回调用方（对话执行层）接管
        return result if isinstance(result, (str, DelegateAction)) else json.dumps(result, ensure_ascii=False)


REGISTRY = ToolsRegistry()
