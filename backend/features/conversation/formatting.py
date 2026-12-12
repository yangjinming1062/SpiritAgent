import json
from typing import Protocol

from infrastructure.text import format_local_iso, safe_json_loads
from pydantic import JsonValue
from runtime.presets import COMPANION_PRESET_ID
from sqlalchemy import ColumnElement, and_, case, cast, column, false, func, literal_column, or_, select
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by
from sqlalchemy.orm.util import AliasedClass

from features.conversation.models import CALL_RECORD_SUBTYPE, Conversation, Message
from features.conversation.replies import CompanionReply, LinkBubble, LinkBubbleInput, MediaBubble, MediaBubbleInput

# 与 chat-runtime.ts 的分段和 JavaScript trim 保持一致。
_BLANK_LINE_SPLIT = r"\r?\n(?:[ \t]*\r?\n)+"
# PostgreSQL Unicode 字面量保留显示空白字符，离线 Alembic 不会把其中的制表符展开为空格。
_DISPLAY_WHITESPACE = literal_column(
    r"U&' \0009\000D\000A\000B\000C\00A0\1680\2000\2001\2002\2003\2004\2005\2006"
    r"\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'"
)


def _is_json_array(content: ColumnElement[str | None] = Message.content) -> ColumnElement[bool]:
    """排除畸形、非数组与 JSONB 无法表示的 \\u0000；调用方须用 CASE 保护强转。"""
    return and_(
        content.op("IS JSON", is_comparison=True)(literal_column("ARRAY")), func.pg_input_is_valid(content, "jsonb")
    )


def message_contains_text(query: str) -> ColumnElement[bool]:
    """逐泡匹配台词，解码 JSON 转义并排除演绎字段；多模态行只匹配文本部分，不扫描附件地址。"""
    parts = (
        func.jsonb_array_elements(cast(Message.content, JSONB)).table_valued(column("value", JSONB)).render_derived()
    )
    text_match = parts.c.value["text"].astext.icontains(query, autoescape=True)
    bubble_match = select(1).select_from(parts).where(text_match).correlate(Message).exists()
    saved_reply = func.coalesce(Message.reply_json, literal_column("'{}'::jsonb"))
    saved_bubbles = saved_reply.op("->", return_type=JSONB)("bubbles")
    link_parts = (
        func.jsonb_array_elements(
            case((func.jsonb_typeof(saved_bubbles) == "array", saved_bubbles), else_=literal_column("'[]'::jsonb"))
        )
        .table_valued(column("value", JSONB))
        .render_derived()
    )
    source_match = (
        select(1)
        .select_from(link_parts)
        .where(
            link_parts.c.value["type"].astext == "link",
            or_(
                link_parts.c.value["title"].astext.icontains(query, autoescape=True),
                link_parts.c.value["url"].astext.icontains(query, autoescape=True),
            ),
        )
        .correlate(Message)
        .exists()
    )
    text_part_match = (
        select(1)
        .select_from(parts)
        .where(
            or_(
                and_(parts.c.value["type"].astext == "input_text", text_match),
                and_(
                    parts.c.value["type"].astext == "input_audio",
                    parts.c.value["transcript"].astext.icontains(query, autoescape=True),
                ),
            )
        )
        .correlate(Message)
        .exists()
    )
    # 未转义的原文不含查询词时跳过 JSON 解码。链接的标题与地址只保存在交付快照中。
    raw_match = Message.content.icontains(query, autoescape=True)
    raw_candidate = or_(raw_match, func.strpos(Message.content, "\\") > 0)
    jsonb_array = _is_json_array()
    return case(
        (Message.content_type == "text", raw_match),
        (~raw_candidate & ~func.coalesce(Message.reply_json.contains({"bubbles": [{"type": "link"}]}), False), false()),
        (and_(Message.content_type == "companion_reply", jsonb_array), or_(bubble_match, source_match)),
        (and_(Message.content_type == "multimodal_v1", jsonb_array), text_part_match),
        else_=false(),
    )


def _visible_message_text(message: type[Message] | AliasedClass[Message] = Message) -> ColumnElement[str | None]:
    """多模态正文只取字符串 input_text 并保留数组顺序，与 extractMessageContent 一致。"""
    parts = (
        func.jsonb_array_elements(cast(message.content, JSONB))
        .table_valued(column("value", JSONB), with_ordinality="position")
        .render_derived()
    )
    joined = (
        select(func.string_agg(parts.c.value["text"].astext, aggregate_order_by("\n", parts.c.position)))
        .where(parts.c.value["type"].astext == "input_text", func.jsonb_typeof(parts.c.value["text"]) == "string")
        .correlate(message)
        .scalar_subquery()
    )
    return case(
        (and_(message.content_type == "multimodal_v1", _is_json_array(message.content)), joined), else_=message.content
    )


def _companion_user_bubble_count(message: type[Message] | AliasedClass[Message] = Message) -> ColumnElement[int]:
    """陪伴用户行分段去空；空正文或纯附件与界面一致，至少保留一泡。"""
    segments = (
        func.regexp_split_to_table(_visible_message_text(message), _BLANK_LINE_SPLIT)
        .table_valued("segment")
        .render_derived()
    )
    return (
        select(func.greatest(func.count(), 1))
        .select_from(segments)
        .where(func.btrim(segments.c.segment, _DISPLAY_WHITESPACE) != "")
        .correlate(message)
        .scalar_subquery()
    )


def visible_bubble_count(
    message: type[Message] | AliasedClass[Message] = Message,
    conversation: type[Conversation] | AliasedClass[Conversation] = Conversation,
) -> ColumnElement[int]:
    """已保存消息的聊天气泡数；查询须关联 Conversation，系统状态与工具记录不计。"""
    saved_bubbles = message.reply_json["bubbles"]
    reply_bubbles = func.conversation_reply_bubble_count(saved_bubbles, conversation.system_preset_id)
    assistant_text = func.btrim(_visible_message_text(message), _DISPLAY_WHITESPACE)
    has_media = case(
        (
            func.jsonb_typeof(message.media_json) == "array",
            message.media_json.path_exists(literal_column("'strict $[*] ? (@.type() == \"object\")'::jsonpath")),
        ),
        else_=false(),
    )
    return case(
        (message.call_record_id.is_not(None), 0),
        (message.subtype == CALL_RECORD_SUBTYPE, case((message.call_duration_ms.is_not(None), 1), else_=0)),
        (
            and_(
                message.role == "user",
                conversation.system_preset_id == COMPANION_PRESET_ID,
                conversation.parent_id.is_(None),
                or_(message.subtype.is_(None), message.subtype == ""),
            ),
            _companion_user_bubble_count(message),
        ),
        (message.role == "user", 1),
        (
            and_(message.role == "assistant", message.content_type == "companion_reply"),
            case((func.jsonb_typeof(saved_bubbles) == "array", reply_bubbles), else_=0),
        ),
        (and_(message.role == "assistant", or_(assistant_text != "", has_media)), 1),
        else_=0,
    )


class MessageTextSource(Protocol):
    content: str | None
    content_type: str
    reply_json: dict | None


def companion_context_items(message: MessageTextSource, *, dialogue_only: bool) -> list[dict[str, JsonValue]]:
    delivery, source = CompanionReply.load_saved_snapshot(message.reply_json or {}, message.content or "")
    media = {b.media_id: b for b in delivery.bubbles if isinstance(b, MediaBubble)}
    links = {b.topic_id: b for b in delivery.bubbles if isinstance(b, LinkBubble)}
    return [
        {**bubble.model_dump(), "status": media[bubble.media_id].status}
        if isinstance(bubble, MediaBubbleInput)
        else links[bubble.topic_id].model_dump()
        if isinstance(bubble, LinkBubbleInput)
        else bubble.model_dump(include={"type", "text"} if dialogue_only else None, exclude_unset=True)
        for bubble in source.root
        if not isinstance(bubble, MediaBubbleInput)
        or not media[bubble.media_id].followup_source_id
        or media[bubble.media_id].status in {"pending", "result_unknown"}
    ]


def companion_context_content(message: MessageTextSource, *, dialogue_only: bool = False) -> str:
    return json.dumps(companion_context_items(message, dialogue_only=dialogue_only), ensure_ascii=False)


def message_text(m: MessageTextSource) -> str:
    """提取可读内容；结构化回复保留逐泡数组，只移除演绎，不合并气泡。"""
    raw = (m.content or "").strip()
    content_type = m.content_type

    if not raw:
        return ""

    if content_type == "multimodal_v1":
        parsed = safe_json_loads(raw, default=None)
        if isinstance(parsed, list):
            return "\n".join(
                p.get("text", "") if p.get("type") == "input_text" else p.get("transcript", "")
                for p in parsed
                if isinstance(p, dict) and p.get("type") in {"input_text", "input_audio"}
            ).strip()
        return raw

    if content_type == "companion_reply":
        return companion_context_content(m, dialogue_only=True)
    return raw


def format_messages_compact(
    msgs: list[Message], *, user_local_tz: str | None = None, max_content_chars: int | None = None
) -> str:
    """保留会话与消息来源、发言归属、时间和工具关联；正文换行不能伪装成另一条发言。"""
    records = []
    for msg in msgs:
        content: str | list[dict[str, JsonValue]]
        if msg.content_type == "companion_reply":
            if not (msg.content or "").strip() and not msg.tool_calls:
                continue
            content = companion_context_items(msg, dialogue_only=True)
        else:
            content = message_text(msg)
            if not content and not msg.tool_calls:
                continue
        record = {
            "session_id": str(msg.conversation_id),
            "message_id": str(msg.id),
            "role": msg.role,
            "created_at": format_local_iso(msg.created_at, user_local_tz)
            if user_local_tz is not None and msg.created_at
            else msg.created_at.isoformat()
            if msg.created_at
            else None,
            "content": content,
        }
        if max_content_chars is not None:
            rendered = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
            if len(rendered) > max_content_chars:
                split = max_content_chars // 2
                record["content"] = {
                    "opening": rendered[:split],
                    "ending": rendered[len(rendered) - max_content_chars + split :],
                    "excerpted": True,
                }
        if msg.subtype:
            record["subtype"] = msg.subtype
        if msg.tool_calls:
            record["tool_calls"] = msg.tool_calls or []
        if msg.tool_call_id:
            record["tool_call_id"] = msg.tool_call_id
        records.append(record)
    return json.dumps(records, ensure_ascii=False) if records else ""
