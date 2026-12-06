"""Browser tool assembly and lifecycle entry points."""

from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import replace
from typing import Any

from spirit_agent_runner.contracts.context import bind_context
from spirit_agent_runner.contracts.tooling import ToolContext, ToolDefinition
from spirit_agent_runner.features.browser.ownership import BROWSER_MANAGER
from spirit_agent_runner.features.browser.session import BrowserManager
from spirit_agent_runner.features.browser.tools import (
    batch,
    capture,
    cdp,
    cookies,
    dialog,
    emulation,
    inspection,
    interactions,
    navigation,
    snapshot,
    tabs,
    vision,
)


def _bind_handler(manager: BrowserManager, definition: ToolDefinition) -> Callable[[ToolContext, dict[str, Any]], Any]:
    def invoke(context: ToolContext, args: dict[str, Any]) -> Any:
        # 弹窗应答可解开另一个调用的等待。
        scope = nullcontext() if definition.name == "browser_dialog" else manager.command()
        with bind_context(BROWSER_MANAGER, manager), scope:
            return definition.handler(context, args)

    return invoke


def get_tool_definitions(manager: BrowserManager) -> list[ToolDefinition]:
    definitions: list[ToolDefinition] = []
    for module in (
        batch,
        capture,
        cdp,
        cookies,
        dialog,
        emulation,
        inspection,
        interactions,
        navigation,
        snapshot,
        tabs,
        vision,
    ):
        for definition in module.get_tool_definitions():
            definitions.append(replace(definition, handler=_bind_handler(manager, definition)))
    return definitions
