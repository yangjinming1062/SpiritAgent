from typing import Any

# 可切换的工具集对应 Client 工具集目录，Runner 工具由 tools.list 源头过滤。
_TOOLSET_TOOL_NAMES: dict[str, tuple[str, ...]] = {
    "memory": ("memory_retain", "memory_recall", "memory_inspect"),
    "web_tools": ("web_search", "web_extract"),
    "messaging": ("send_message_tool",),
    "scheduled_tasks": ("cronjob", "companion_wait"),
    "agent_delegation": ("agent_delegate_tool",),
}


def disabled_backend_tool_names(user_settings: dict[str, Any]) -> set[str]:
    """因所属工具集被禁用而要对 backend/memory 桶隐藏的工具名集合。toolsets.disabled 畸形时返回空集（fail-open）——与 Runner 侧对齐：宁可多暴露工具，也不能因一个坏值把整张工具表清空。"""
    raw = user_settings.get("toolsets.disabled")
    if not isinstance(raw, list):
        return set()
    disabled_ids = {i.strip() for i in raw if isinstance(i, str) and i.strip()}
    return {name for tid, names in _TOOLSET_TOOL_NAMES.items() if tid in disabled_ids for name in names}
