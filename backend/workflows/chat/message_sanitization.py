import json
from typing import Any

from infrastructure.ai.providers.base import ProviderConfig
from infrastructure.ai.responses import approx_responses_tokens
from infrastructure.ai.token_budget import (
    ContextOverflowError,
    material_input_window,
    request_input_tokens,
    request_output_budget,
)
from infrastructure.logger import get_logger
from infrastructure.text import approx_text_tokens, is_time_context_text

logger = get_logger(__name__)

# Responses API 输入媒体 part 类型 → 占位文本；较早的历史条目与格式恢复请求不携带媒体。
_MEDIA_PART_PLACEHOLDERS = {"input_image": "[screenshot]", "input_video": "[video]", "input_audio": "[audio]"}
# 确定性窗口：保留的最近输入项数、其中仍携带媒体的最近项数、历史条目字符上限。
_MAX_RECENT_ITEMS = 40
_MEDIA_RECENT_ITEMS = 10
_MAX_CHARS_PER_ITEM = 15000


def _repair_json_text(raw: str) -> str | None:
    """字符串感知的 JSON 修复：转义字符串内的控制字符；字符串外删除紧邻闭括号的尾逗号和多余的闭括号，并按嵌套顺序补齐缺失的闭括号。字符串未结束或括号错配时返回 None。"""
    out: list[str] = []
    closers: list[str] = []
    # 字符串外、后面尚未出现其他内容的逗号；紧随其后的是闭括号（或输入结束）时才删除。
    comma_index: int | None = None
    in_string = False
    chars = iter(raw)
    for ch in chars:
        if in_string:
            if ch == "\\":
                out.append(ch + next(chars, ""))
            elif ch == '"':
                in_string = False
                out.append(ch)
            elif ord(ch) < 0x20:
                out.append(f"\\u{ord(ch):04x}")
            else:
                out.append(ch)
        elif ch in " \t\r\n":
            out.append(ch)
        elif ch in "}]":
            if comma_index is not None:
                out[comma_index] = ""
                comma_index = None
            if not closers:
                continue
            if closers.pop() != ch:
                return None
            out.append(ch)
        else:
            comma_index = len(out) if ch == "," else None
            if ch == '"':
                in_string = True
            elif ch in "{[":
                closers.append("}" if ch == "{" else "]")
            out.append(ch)
    if in_string:
        return None
    if comma_index is not None:
        out[comma_index] = ""
    return "".join(out) + "".join(reversed(closers))


def parse_tool_call_arguments(raw_args: str, tool_name: str) -> dict[str, Any] | None:
    """尽力解析并修复 LLM tool-call 参数；空值、None 与 null 是无参调用，返回空字典。不可修复或不是 JSON 对象时返回 None，调用方须向模型报告参数错误而不是以空参数派发。参数含用户数据与凭据，日志只记录长度。"""
    if not raw_args:
        return {}
    raw = raw_args.strip()
    try:
        parsed = _repair_json(raw, tool_name)
    except RecursionError:
        parsed = None
    if isinstance(parsed, dict):
        return parsed
    logger.warning(
        "Invalid tool_call arguments, tool not dispatched", extra={"tool_name": tool_name, "raw_len": len(raw)}
    )
    return None


def _repair_json(raw: str, tool_name: str) -> object:
    """返回解析结果；空值、None 与 null 是无参调用，返回 {}；不可修复时返回 None。"""
    if not raw:
        logger.warning("Sanitized empty tool_call arguments", extra={"tool_name": tool_name})
        return {}

    if raw in ("None", "null"):
        logger.warning("Sanitized null tool_call arguments", extra={"tool_name": tool_name})
        return {}

    try:
        return json.loads(raw)
    except ValueError:
        pass
    try:
        parsed = json.loads(raw, strict=False)
    except ValueError:
        pass
    else:
        logger.warning("Repaired unescaped control chars in tool_call arguments", extra={"tool_name": tool_name})
        return parsed

    repaired = _repair_json_text(raw)
    if repaired is None:
        return None
    try:
        parsed = json.loads(repaired)
    except ValueError:
        return None
    logger.warning("Repaired malformed tool_call arguments", extra={"tool_name": tool_name, "raw_len": len(raw)})
    return parsed


def _truncate_response_text(value: Any, max_chars: int) -> Any:
    if isinstance(value, str):
        return (
            value
            if len(value) <= max_chars
            else value[:max_chars] + f"\n\n[... Truncated from {len(value)} chars to save context ...]"
        )
    if isinstance(value, list):
        return [_truncate_response_text(item, max_chars) for item in value]
    if isinstance(value, dict):
        return {
            key: item
            if key in ("image_url", "video_url", "audio_url", "data")
            else _truncate_response_text(item, max_chars)
            for key, item in value.items()
        }
    return value


def replace_media_parts(parts: list) -> list:
    return [
        {"type": "input_text", "text": _MEDIA_PART_PLACEHOLDERS[part["type"]]}
        if isinstance(part, dict) and part.get("type") in _MEDIA_PART_PLACEHOLDERS
        else part
        for part in parts
    ]


def _tool_history_entry(item: dict[str, Any]) -> dict[str, Any]:
    # 工具帧改写为文字资料，多模态结果的媒体只留占位，不把 data URL 当文字写入。
    output = item.get("output")
    return {**item, "output": replace_media_parts(output)} if isinstance(output, list) else item


def reply_repair_history(input_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """恢复请求保留历史顺序与工具结果事实，排除原生工具续轮帧和中间推理。"""
    return [
        {
            "role": "user",
            "content": [
                {
                    "type": "input_text",
                    "text": json.dumps({"tool_history": _tool_history_entry(item)}, ensure_ascii=False),
                }
            ],
        }
        if item.get("type") in {"function_call", "function_call_output"}
        else item
        for item in input_items
        if item.get("type") != "reasoning"
    ]


def _normalize_older_response_item(item: dict, *, replace_images: bool, max_chars: int) -> dict:
    normalized = dict(item)
    if replace_images:
        # 消息的媒体在 content，多模态工具结果的媒体在 function_call_output 的 output。
        for key in ("content", "output"):
            if isinstance(normalized.get(key), list):
                normalized[key] = replace_media_parts(normalized[key])
    return _truncate_response_text(normalized, max_chars)


def _is_user_anchor(item: dict[str, Any]) -> bool:
    if item.get("role") != "user":
        return False
    content = item.get("content")
    if isinstance(content, str):
        return not is_time_context_text(content)
    if isinstance(content, list) and len(content) == 1:
        part = content[0]
        if isinstance(part, dict) and part.get("type") == "input_text":
            return not is_time_context_text(part.get("text") or "")
    return True


def _user_run_start(items: list[dict[str, Any]], start: int, checkpoints: set[int]) -> int:
    while start > 0 and items[start - 1].get("role") == "user" and start - 1 not in checkpoints:
        start -= 1
    return start


def _removed_history_item(count: int) -> dict[str, Any]:
    return {
        "role": "user",
        "content": [
            {
                "type": "input_text",
                "text": f"[... {count} early conversation items removed for context window management ...]",
            }
        ],
    }


def tool_call_positions(items: list[dict[str, Any]]) -> dict[str, int]:
    return {
        item["call_id"]: index
        for index, item in enumerate(items)
        if item.get("type") == "function_call" and item.get("call_id")
    }


def truncate_responses_context(context: dict[str, Any]) -> dict[str, Any]:
    """按完整工具批次选取历史。检查点和本轮输入留到实际模型请求中按窗口取舍。"""
    items = context["input"]
    checkpoint_indices = set(context.get("checkpoint_indices", ()))
    protected_start = context.get("current_input_start")
    if protected_start is None:
        protected_start = _user_run_start(items, len(items), checkpoint_indices)
    keep_start = min(protected_start, max(0, len(items) - _MAX_RECENT_ITEMS))
    call_positions = tool_call_positions(items)
    # 并行调用先成批写入，再写结果；按 call_id 扩展边界，不能只退到最近一个调用。
    for index in range(len(items) - 1, -1, -1):
        if index < keep_start:
            break
        item = items[index]
        if item.get("type") == "function_call_output":
            keep_start = min(keep_start, call_positions.get(item.get("call_id"), index))

    def retained_item(index: int) -> dict[str, Any]:
        if index in checkpoint_indices or index >= protected_start:
            return items[index]
        return _normalize_older_response_item(
            items[index],
            replace_images=index < max(keep_start, len(items) - _MEDIA_RECENT_ITEMS),
            max_chars=_MAX_CHARS_PER_ITEM,
        )

    kept_indices: list[int | None] = list(range(keep_start, len(items)))
    kept = [retained_item(i) for i in range(keep_start, len(items))]
    if keep_start > 0:
        anchor_index = next(
            (
                index
                for index in range(keep_start - 1, -1, -1)
                if index not in checkpoint_indices and _is_user_anchor(items[index])
            ),
            None,
        )
        retained_indices = sorted(index for index in checkpoint_indices if index < keep_start)
        if anchor_index is not None:
            retained_indices.append(anchor_index)
            retained_indices.sort()
        prefix = [retained_item(i) for i in retained_indices]
        kept_indices = [*retained_indices, *kept_indices]
        removed = keep_start - len(retained_indices)
        if removed:
            prefix.append(_removed_history_item(removed))
            kept_indices.insert(len(retained_indices), None)
        kept = prefix + kept
    user_indices = set(context.get("user_input_indices", ()))
    return {
        "instructions": context["instructions"],
        "input": kept,
        **(
            {"current_input_start": kept_indices.index(context["current_input_start"])}
            if "current_input_start" in context
            else {}
        ),
        "user_input_indices": [index for index, original in enumerate(kept_indices) if original in user_indices],
        "checkpoint_indices": [index for index, original in enumerate(kept_indices) if original in checkpoint_indices],
    }


def _fit_input_text(
    request: dict[str, Any], config: ProviderConfig, indices: set[int], room: int, *, summary: bool
) -> list[dict[str, Any]]:
    """在请求副本中裁剪正文，保留工具配对、媒体和本轮长文本末尾的修正。"""
    items = request["input"]

    def shorten(text: str, limit: int) -> str:
        if len(text) <= limit:
            return text
        label = "Conversation summary truncated" if summary else "Truncated"
        marker = f"[... {label} from {len(text)} chars to fit the context window ...]"
        head = limit if summary else (limit + 1) // 2
        tail = limit - head
        parts = (text[:head], marker, text[len(text) - tail :])
        clipped = "\n\n".join(part for part in parts if part)
        return clipped if approx_text_tokens(clipped) < approx_text_tokens(text) else text

    def candidate(limit: int) -> list[dict[str, Any]]:
        fitted = list(items)
        for index in indices:
            item = items[index]
            key = "output" if item.get("type") == "function_call_output" else "content"
            content = item.get(key)
            if isinstance(content, str):
                fitted[index] = {**item, key: shorten(content, limit)}
            elif isinstance(content, list):
                fitted[index] = {
                    **item,
                    key: [
                        {**part, "text": shorten(part["text"], limit)}
                        if isinstance(part, dict)
                        and part.get("type") in {"input_text", "output_text"}
                        and isinstance(part.get("text"), str)
                        else part
                        for part in content
                    ],
                }
        return fitted

    best = candidate(0)
    minimum = approx_responses_tokens("", best)
    if not summary:
        # 必需输入已经超窗。扣除指令、媒体和工具等固定开销，在剩余空间中兼顾本轮正文和回复。
        available = request_output_budget(config, {**request, "input": best})
        room = max(room, minimum + 2 * available // 3)
    if minimum >= room:
        return best
    low, high = 0, 4 * room
    while low < high:
        middle = (low + high + 1) // 2
        trial = candidate(middle)
        if approx_responses_tokens("", trial) <= room:
            best, low = trial, middle
        else:
            high = middle - 1
    return best


def _fit_history_suffix(
    items: list[dict[str, Any]], costs: list[int], protected: int, checkpoints: set[int], room: int
) -> tuple[list[dict[str, Any]], set[int], bool]:
    if not protected:
        return items, checkpoints, False
    call_positions = tool_call_positions(items)
    result_ends = [0] * protected
    last_anchor = fallback = -1
    for index, item in enumerate(items):
        if item.get("type") == "function_call_output":
            call = call_positions.get(item.get("call_id"), index)
            if call < min(index, protected):
                result_ends[call] = index
        if _is_user_anchor(item):
            last_anchor = index
            if index not in checkpoints:
                fallback = index

    history = items.copy()
    for index in range(protected):
        if index not in checkpoints:
            history[index] = _normalize_older_response_item(
                items[index], replace_images=index < len(items) - _MEDIA_RECENT_ITEMS, max_chars=_MAX_CHARS_PER_ITEM
            )
            if history[index] != items[index]:
                costs[index] = approx_responses_tokens("", history[index])
    fallback_item = (
        _normalize_older_response_item(items[fallback], replace_images=True, max_chars=_MAX_CHARS_PER_ITEM)
        if fallback >= 0
        else None
    )
    fallback_cost = approx_responses_tokens("", fallback_item)

    # 只枚举不会切开工具调用和结果的边界。移动边界只扣除本次移出的条目。
    total = sum(costs)
    removed = 0
    last_result = 0
    chosen = 0
    use_fallback = False
    fits = False
    marker = None
    for cut in range(protected + 1):
        if cut:
            last_result = max(last_result, result_ends[cut - 1])
            if cut - 1 not in checkpoints:
                total -= costs[cut - 1]
                removed += 1
            if cut <= last_result:
                continue
        elif not result_ends[0]:
            continue
        chosen = cut
        use_fallback = fallback >= 0 and cut > last_anchor
        count = removed - int(use_fallback)
        marker = _removed_history_item(count) if count else None
        if total + (fallback_cost if use_fallback else 0) + approx_responses_tokens("", marker) <= room:
            fits = True
            break

    ordered = sorted(index for index in checkpoints if index < chosen)
    if use_fallback:
        ordered.append(fallback)
        ordered.sort()
    prefix = [fallback_item if index == fallback and fallback_item is not None else items[index] for index in ordered]
    mapped = {pos for pos, index in enumerate(ordered) if index in checkpoints}
    if marker is not None:
        prefix.append(marker)
    mapped.update(len(prefix) + index - chosen for index in checkpoints if index >= chosen)
    return [*prefix, *history[chosen:]], mapped, fits


def fit_chat_history(context: dict[str, Any], request: dict[str, Any], config: ProviderConfig) -> list[dict[str, Any]]:
    """优先留出回复空间，依次缩减较早历史和检查点。必需输入单独超窗时才裁剪本轮正文。"""
    items = request["input"]
    room = material_input_window(config) - request_input_tokens({**request, "input": []})
    costs = [approx_responses_tokens("", item) for item in items]
    if not items or sum(costs) <= room:
        return items

    original = context["input"]
    checkpoints = set(context.get("checkpoint_indices", ()))
    users = context.get("user_input_indices") or [
        i for i, item in enumerate(original) if item.get("role") == "user" and i not in checkpoints
    ]
    anchor = context.get("current_input_start")
    if anchor is None:
        anchor = _user_run_start(original, max(users, default=max(0, len(original) - 1)), checkpoints)
    protected_items = {id(item) for item in original[anchor:]}
    protected = next((i for i, item in enumerate(items) if id(item) in protected_items), 0)
    checkpoint_items = {id(original[i]) for i in checkpoints}
    checkpoint_indices = {i for i, item in enumerate(items) if id(item) in checkpoint_items}
    # 终端重试可移除推理帧、改写工具项，检查点位置按此次请求重新映射。
    kept, checkpoint_indices, fits = _fit_history_suffix(items, costs, protected, checkpoint_indices, room)
    if fits:
        return kept
    if checkpoint_indices:
        kept = _fit_input_text({**request, "input": kept}, config, checkpoint_indices, room, summary=True)
    try:
        request_output_budget(config, {**request, "input": kept})
    except ContextOverflowError:
        required = {id(item) for item in items[protected:]}
        editable = {i for i, item in enumerate(kept) if id(item) in required}
        kept = _fit_input_text({**request, "input": kept}, config, editable, room, summary=False)
    return kept
