"""工具目录、可用性缓存和统一执行边界。"""

import asyncio
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from typing import Any

from spirit_agent_runner.contracts.config import get_disabled_toolset_ids
from spirit_agent_runner.contracts.context import invocation_scope
from spirit_agent_runner.contracts.tooling import ToolContext, ToolDefinition, ToolError, ToolOutcomeUnknown
from spirit_agent_runner.infrastructure.async_bridge import run_in_thread
from spirit_agent_runner.infrastructure.redact import redact_sensitive_text


class ToolCatalog:
    def __init__(self, definitions: Iterable[ToolDefinition]) -> None:
        self._tools: dict[str, ToolDefinition] = {}
        for definition in definitions:
            if definition.name in self._tools:
                raise ValueError(f"Duplicate tool definition: {definition.name}")
            schema = definition.schema
            if isinstance(schema, dict) and schema.get("name") != definition.name:
                raise ValueError(f"Tool schema name mismatch: {definition.name}")
            self._tools[definition.name] = definition
        self._probes: dict[Callable[[], bool], tuple[bool, float]] = {}

    def invalidate_probes(self) -> None:
        self._probes.clear()

    def _available(self, check: Callable[[], bool] | None) -> bool:
        if check is None:
            return True
        if (cached := self._probes.get(check)) is not None and time.monotonic() < cached[1]:
            return cached[0]
        try:
            available = bool(check())
        except Exception:
            available = False
        self._probes[check] = available, time.monotonic() + (60.0 if available else 30.0)
        return available

    @property
    def names(self) -> list[str]:
        return list(self._tools)

    def definition(self, name: str, context: ToolContext) -> ToolDefinition:
        definition = self._tools.get(name)
        if definition is None:
            raise ToolError(f"Tool '{name}' not found locally.")
        if definition.toolset_id in get_disabled_toolset_ids(context.config):
            raise ToolError(f"Tool '{name}' is disabled in the user's tool settings")
        return definition

    def schemas(self, context: ToolContext) -> list[dict[str, Any]]:
        schemas = []
        disabled = get_disabled_toolset_ids(context.config)
        for definition in self._tools.values():
            if definition.toolset_id not in disabled and self._available(definition.check_fn):
                schema = definition.schema
                schemas.append(schema() if callable(schema) else schema)
        return schemas

    def validate(self) -> None:
        for definition in self._tools.values():
            schema = definition.schema() if callable(definition.schema) else definition.schema
            if schema.get("name") != definition.name or not isinstance(schema.get("parameters"), dict):
                raise ValueError(f"Invalid schema: {definition.name}")


class ToolExecutor:
    def __init__(self, catalog: ToolCatalog, scope: Callable[[], AbstractContextManager[Any]]) -> None:
        self.catalog = catalog
        self._scope = scope

    def schemas(self, context: ToolContext) -> list[dict[str, Any]]:
        with invocation_scope(context), self._scope():
            return self.catalog.schemas(context)

    @contextmanager
    def _bound_tool(self, context: ToolContext, name: str) -> Iterator[ToolDefinition]:
        try:
            with invocation_scope(context), self._scope():
                yield self.catalog.definition(name, context)
        except ToolError as error:
            raise type(error)(redact_sensitive_text(str(error), config=context.config)) from error
        except Exception as error:
            raise ToolOutcomeUnknown(
                redact_sensitive_text(f"Tool execution failed: {type(error).__name__}: {error}", config=context.config)
            ) from error

    async def invoke(self, context: ToolContext, name: str, args: dict[str, Any]) -> Any:
        if context.cancel_event.is_set():
            raise asyncio.CancelledError
        try:
            with self._bound_tool(context, name) as definition:
                if definition.is_async:
                    return await definition.handler(context, args)
                return await run_in_thread(definition.handler, context, args, on_cancel=context.cancel_event.set)
        except asyncio.CancelledError:
            context.cancel_event.set()
            raise

    def invoke_sync(self, context: ToolContext, name: str, args: dict[str, Any]) -> Any:
        """代码子进程的工作线程入口，与直接调用共享策略和上下文。"""
        if context.cancel_event.is_set():
            raise ToolError("cancelled")
        with self._bound_tool(context, name) as definition:
            if definition.is_async:
                return asyncio.run(definition.handler(context, args))
            return definition.handler(context, args)
