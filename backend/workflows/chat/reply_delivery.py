import json
import re
from collections import Counter
from collections.abc import Collection, Iterable, Mapping
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal

from features.companion.intent_contracts import DeferredReply
from features.conversation.replies import (
    CompanionReply,
    CompanionReplyInput,
    LinkBubble,
    LinkBubbleInput,
    MediaBubble,
    MediaBubbleInput,
    TextBubble,
    VoiceBubble,
    VoiceBubbleInput,
)
from features.conversation.reply_media import resolve_reply_media
from features.media.turn_state import MediaTurnState
from infrastructure.ai.providers.base import ProviderConfig
from infrastructure.ai.providers.speech_style import speech_performance_schema, validate_speech_style
from infrastructure.ai.speech_contracts import SpeechSegment, SpeechStyle
from infrastructure.api_ids import ResourceId, parse_resource_id
from infrastructure.text import resolve_prompt_text, strict_json_loads
from pydantic import BaseModel, ConfigDict, Field, JsonValue, TypeAdapter, ValidationError

from workflows.chat.prompts import (
    COMPANION_DIALOGUE_FIELD_GUIDANCES,
    COMPANION_REPAIR_TEXT_FIELD_GUIDANCES,
    COMPANION_WRITTEN_FIELD_GUIDANCES,
)
from workflows.chat.reply_links import ReplyReferences, reference_spans, validate_reply_links
from workflows.chat.turn_errors import CompanionReplyFormatError


class _ReplyEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["dialogue", "written", "recollection"]
    bubbles: list[dict[str, JsonValue]]
    used_topic_ids: list[Annotated[ResourceId, Field(gt=0, strict=True)]] = Field(default_factory=list)

    @property
    def delivery_kind(self) -> Literal["dialogue", "written"]:
        return "written" if self.kind == "written" else "dialogue"


class _QuietReply(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["quiet"]
    bubbles: list[dict] = Field(max_length=0)
    used_topic_ids: list[int] = Field(default_factory=list, max_length=0)


class _DeferredReply(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["defer"]
    bubbles: list[dict] = Field(max_length=0)
    used_topic_ids: list[int] = Field(default_factory=list, max_length=0)
    followup: DeferredReply


# 英文句点还可用于小数、缩写和省略号，交付前单独检查句界。
_ENDING_CHARACTERS = r"[ \t~～…♡♥❤\"'”’」』☀-➿🇦-🫿\uFE0F\u200D]"
_END_DECORATION = _ENDING_CHARACTERS + "*"
_ENDING_SUFFIX = re.compile(_END_DECORATION)
_DIALOGUE_TEXT_PATTERN = r"^[^\r\n\\（）()*。！？!?]*[。！？!?]*" + _END_DECORATION + "$"
_SENTENCE_END = re.compile(r"[。！？!?]+|(?<!\.)\.(?!\.)(?=" + _ENDING_CHARACTERS + r"|\s|$)")
# 最长为 Prof.；多字母缩写只需识别末两段（如 U.S.A. 的 S.A.）。
_ABBREVIATION = re.compile(r"\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|[A-Z]\.[A-Z])\.$", re.IGNORECASE)
_NEXT_OBJECT = re.compile(r"\s*\{")
_SPEECH_SEGMENTS_ADAPTER = TypeAdapter(list[SpeechSegment])


def unwrap_companion_reply_fence(raw: str, *, partial: bool = False) -> str:
    """流式读取只需完整的起始行，终态还须匹配结束围栏。"""
    opening = re.match(r"\s*```(?:json)?[ \t]*\r?\n", raw, flags=re.IGNORECASE)
    if opening is None:
        return raw
    body = raw[opening.end() :]
    closing = re.search(r"\r?\n```\s*\Z", body)
    if closing is not None:
        return body[: closing.start()]
    return body if partial else raw


def _read_reply(raw: str) -> tuple[str, object]:
    content = unwrap_companion_reply_fence(raw)
    try:
        return content, strict_json_loads(content)
    except json.JSONDecodeError:
        repaired = _repair_closers(content.strip())
        if repaired is None:
            raise
        return repaired, strict_json_loads(repaired)


def _repair_closers(text: str) -> str | None:
    """只补对象和数组之间缺失的闭合符，不改字符串或补截断的结尾。"""
    if not text.startswith("{") or not text.endswith("}"):
        return None
    closers: list[str] = []
    output: list[str] = []
    in_string = escaped = False
    for index, char in enumerate(text):
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "{[":
            closers.append("}" if char == "{" else "]")
        elif char == "," and closers and closers[-1] == "}" and _NEXT_OBJECT.match(text, index + 1):
            while closers and closers[-1] != "]":
                output.append(closers.pop())
            if not closers:
                return None
        elif char in "}]":
            while closers and closers[-1] != char:
                output.append(closers.pop())
            if not closers:
                return None
            closers.pop()
        output.append(char)
    return None if in_string or closers else "".join(output)


def _invalid_performance(index: int, path: tuple[str | int, ...], message: str) -> ValidationError:
    return ValidationError.from_exception_data(
        "CompanionReplyInput",
        [{"type": "value_error", "loc": (index, "voice", "speech", *path), "ctx": {"error": ValueError(message)}}],
    )


def companion_reply_schema(
    speech_config: ProviderConfig | None,
    *,
    language: str,
    allow_silence: bool,
    allow_deferral: bool = False,
    allow_media: bool,
    repair: bool = False,
    topic_ids: tuple[int, ...] = (),
) -> dict:
    schema = _ReplyEnvelope.model_json_schema()
    definitions = CompanionReplyInput.model_json_schema()["$defs"]
    bubble_types = ["TextBubble"]
    if topic_ids:
        bubble_types.append("LinkBubbleInput")
    if allow_media:
        bubble_types.append("MediaBubbleInput")
    if speech_config is not None:
        bubble_types.append("VoiceBubbleInput")
    definitions = schema["$defs"] = {name: definitions[name] for name in bubble_types}
    usage = schema["properties"]["used_topic_ids"]
    usage.update(
        maxItems=len(topic_ids),
        uniqueItems=True,
        description="IDs of supplied topics actually discussed or shared; use [] when none were used.",
    )
    if topic_ids:
        allowed = [str(topic_id) for topic_id in topic_ids]
        usage["items"]["enum"] = allowed
        definitions["LinkBubbleInput"]["properties"]["topic_id"]["enum"] = allowed
    schema["properties"]["bubbles"] = {
        "type": "array",
        # 空修正表示无可恢复内容，交付时仍使用实际回合的沉默权限。
        "minItems": 0 if allow_silence or allow_deferral or repair else 1,
        "items": {"anyOf": [{"$ref": f"#/$defs/{name}"} for name in bubble_types]},
    }
    if speech_config is not None:
        performance = speech_performance_schema(speech_config.provider_name, speech_config.model)
        schema["$defs"].update({**performance.pop("$defs", {}), "SpeechPerformance": performance})
    if repair:
        for name in ("TextBubble", "VoiceBubbleInput"):
            if name in definitions:
                definitions[name]["properties"]["text"]["description"] = resolve_prompt_text(
                    COMPANION_REPAIR_TEXT_FIELD_GUIDANCES, language
                )
    else:
        if "VoiceBubbleInput" in definitions:
            definitions["VoiceBubbleInput"]["properties"]["text"]["description"] = resolve_prompt_text(
                COMPANION_DIALOGUE_FIELD_GUIDANCES, language
            )
        definitions["TextBubble"]["properties"]["text"]["description"] = (
            "kind=dialogue or recollection: "
            + resolve_prompt_text(COMPANION_DIALOGUE_FIELD_GUIDANCES, language)
            + " kind=written: "
            + resolve_prompt_text(COMPANION_WRITTEN_FIELD_GUIDANCES, language)
        )
    kinds = schema["properties"]["kind"]["enum"]
    if allow_silence:
        kinds.append("quiet")
    if allow_deferral:
        kinds.append("defer")
        definitions["DeferredReply"] = DeferredReply.model_json_schema()
        schema["properties"]["followup"] = {"$ref": "#/$defs/DeferredReply"}
    return schema


def reply_draft_parts(raw: str, topic_ids: Collection[int]) -> tuple[list[dict] | None, list[int], set[int]]:
    """提取可修复气泡、须保留顺序的原文卡，以及草稿已使用的获准来源。"""
    try:
        _, values = _read_reply(raw)
    except ValueError:
        return None, [], set()

    def authorized(ids: Iterable[object]) -> list[int]:
        result = []
        for value in ids:
            with suppress(ValueError):
                topic_id = parse_resource_id(value)
                if topic_id in topic_ids:
                    result.append(topic_id)
        return result

    original_ids = values.get("used_topic_ids") if isinstance(values, dict) else None
    used_ids = set(authorized(original_ids)) if isinstance(original_ids, list) else set()
    if values is None:
        return [], [], used_ids
    if isinstance(values, dict):
        if values.get("bubbles") is None and values.keys() <= {"kind", "bubbles", "followup", "used_topic_ids"}:
            return [], [], used_ids
        values = values.get("bubbles", [values] if "type" in values else None)
    if not isinstance(values, list):
        return None, [], used_ids
    links = authorized(b.get("topic_id") for b in values if isinstance(b, dict) and b.get("type") == "link")
    bubbles = values if all(isinstance(value, dict) for value in values) else None
    return bubbles, list(dict.fromkeys(links)), used_ids


def _sentence_parts(text: str) -> list[str]:
    parts: list[str] = []
    start = 0
    for match in _sentence_endings(text):
        end = _ENDING_SUFFIX.match(text, match.end()).end()
        if part := text[start:end].strip():
            parts.append(part)
        start = end
    if part := text[start:].strip():
        parts.append(part)
    return parts or [text]


def _sentence_endings(text: str) -> list[re.Match[str]]:
    references = iter(reference_spans(text))
    span = next(references, None)
    endings = []
    for match in _SENTENCE_END.finditer(text):
        while span and span[1] <= match.start():
            span = next(references, None)
        if span and span[0] <= match.start():
            continue
        if match[0] == "." and _ABBREVIATION.search(text, max(0, match.end() - 5), match.end()):
            continue
        endings.append(match)
    return endings


def _sentence_positions(text: str, parts: list[str]) -> list[tuple[int, int]]:
    """每个分句在原文中的区间；分句是原文的 strip 切片，从上一个终点起定位首次出现。"""
    positions: list[tuple[int, int]] = []
    cursor = 0
    for part in parts:
        start = text.index(part, cursor)
        positions.append((start, start + len(part)))
        cursor = start + len(part)
    return positions


def _split_segments_by_sentence(
    text: str, segments: list[JsonValue], positions: list[tuple[int, int]], index: int
) -> list[list[dict[str, JsonValue]]]:
    """句内标记按分句重新分组：段起点所在句获得其标记，跨句段在句界切开，段间与句末空白不归入任何句。"""
    try:
        source = _SPEECH_SEGMENTS_ADAPTER.validate_python(segments)
    except ValidationError as exc:
        raise ValidationError.from_exception_data(
            "CompanionReplyInput",
            [
                {**error, "loc": (index, "voice", "speech", "segments", *error["loc"])}
                for error in exc.errors(include_url=False)
            ],
        ) from exc
    if "".join(segment.text for segment in source) != text:
        raise _invalid_performance(
            index, ("segments",), "Segment texts must concatenate in order to exactly this bubble's text"
        )
    grouped: list[list[dict[str, JsonValue]]] = [[] for _ in positions]
    offset = 0
    sentence_index = 0
    for segment in source:
        start, end = offset, offset + len(segment.text)
        while sentence_index + 1 < len(positions) and positions[sentence_index][1] <= start:
            sentence_index += 1
        if start == end and (segment.tag is not None or segment.pause is not None):
            grouped[sentence_index].append(segment.model_dump(exclude_unset=True))
        cursor = start
        first = True
        while cursor < end:
            sentence_start, sentence_end = positions[sentence_index]
            cut = min(end, sentence_end)
            piece = text[max(cursor, sentence_start) : cut]
            marked = first and (segment.tag is not None or segment.pause is not None)
            if piece or marked:
                child: dict[str, JsonValue] = {"text": piece}
                if marked:
                    if segment.tag is not None:
                        child["tag"] = segment.tag
                    if segment.pause is not None:
                        child["pause"] = segment.pause
                grouped[sentence_index].append(child)
            first = False
            cursor = cut
            if cursor >= sentence_end and sentence_index + 1 < len(positions):
                sentence_index += 1
            elif cursor < end:
                # 游标已达末句终点却未到段末：剩余是被 strip 掉的尾部空白，无句可分配，直接消费到段末。
                break
        offset = end
    return grouped


def _split_dialogue_bubble(bubble: dict[str, JsonValue], index: int) -> list[dict[str, JsonValue]]:
    if bubble.get("type") not in ("text", "voice") or not isinstance(bubble.get("text"), str):
        return [bubble]
    parts = _sentence_parts(bubble["text"])
    if len(parts) == 1:
        return [bubble]
    speech = bubble.get("speech")
    grouped: list[list[dict[str, JsonValue]]] | None = None
    if bubble["type"] == "voice" and isinstance(speech, dict):
        segments = speech.get("segments") or []
        if not isinstance(segments, list):
            raise _invalid_performance(index, ("segments",), "Voice reply requires a segments array")
        if segments:
            grouped = _split_segments_by_sentence(
                bubble["text"], segments, _sentence_positions(bubble["text"], parts), index
            )
    bubbles = []
    for position, part in enumerate(parts):
        child = {**bubble, "text": part}
        if grouped is not None:
            performance = {key: value for key, value in speech.items() if key != "segments"}
            performance["segments"] = grouped[position] or [{"text": part}]
            child["speech"] = performance
        bubbles.append(child)
    return bubbles


def _fallback_speech_bubbles(values: list[dict[str, JsonValue]], error: ValidationError) -> None:
    paths = [item["loc"] for item in error.errors(include_input=False)]
    if not paths or not all(
        len(path) >= 3 and isinstance(path[0], int) and path[1:3] == ("voice", "speech") for path in paths
    ):
        raise error
    for index in {path[0] for path in paths}:
        bubble = values[index]
        if bubble.get("type") != "voice":
            raise error
        values[index] = {"type": "text", "text": bubble.get("text")}


def _validated_envelope(value: object) -> _ReplyEnvelope:
    draft = _ReplyEnvelope.model_validate(value)
    if len(set(draft.used_topic_ids)) != len(draft.used_topic_ids):
        raise ValueError("Topic references must be unique")
    return draft


def incremental_dialogue(raw: str, *, open_array: bool) -> list[dict[str, JsonValue]] | None:
    """仅当本次开启的是顶层气泡数组且类型已知时提前交付，否则等到对象结束。"""
    content = unwrap_companion_reply_fence(raw, partial=True)
    value = strict_json_loads(content + ("]}" if open_array else ""))
    if not isinstance(value, dict) or value.keys() - _ReplyEnvelope.model_fields.keys():
        raise ValueError("Invalid dialogue fields")
    if open_array and ("kind" not in value or next(reversed(value)) != "bubbles"):
        return None
    draft = _validated_envelope(value)
    if draft.kind != "dialogue":
        raise ValueError("Only dialogue can be delivered incrementally")
    return draft.bubbles


def decode_companion_reply(
    envelope: object, *, references: ReplyReferences, allow_voice_fallback: bool = False
) -> tuple[_ReplyEnvelope, bool]:
    """分句后仍须按气泡协议校验演绎与媒体。"""
    draft = _validated_envelope(envelope)
    degraded = False
    # 分句前核对完整地址，防止查询串中的问号被拆开后丢失校验依据。
    validate_reply_links(draft.bubbles, kind=draft.delivery_kind, references=references)
    values = draft.bubbles
    if draft.kind == "written":
        if not values:
            raise ValueError("A written work requires text content")
        for value in values:
            TextBubble.model_validate(value)
        if len(values) > 1:
            values = [{"type": "text", "text": "\n\n".join(value["text"] for value in values)}]
            TextBubble.model_validate(values[0])
    else:
        values = []
        for index, bubble in enumerate(draft.bubbles):
            try:
                parts = _split_dialogue_bubble(bubble, index)
            except ValidationError as exc:
                if not allow_voice_fallback:
                    raise
                _fallback_speech_bubbles(draft.bubbles, exc)
                degraded = True
                parts = _split_dialogue_bubble(draft.bubbles[index], index)
            values.extend(parts)
        errors = []
        for index, bubble in enumerate(values):
            if bubble.get("type") not in ("text", "voice") or not isinstance(bubble.get("text"), str):
                continue
            text = bubble["text"]
            plain_text = text
            for start, end in reversed(reference_spans(text)):
                plain_text = plain_text[:start] + "URL" + plain_text[end:]
            if not re.fullmatch(_DIALOGUE_TEXT_PATTERN, plain_text) or len(_sentence_endings(text)) > 1:
                if re.search(r"[（）()*]", plain_text):
                    message = (
                        "Dialogue text cannot contain parentheses ( ) （ ） or asterisks *. Remove formatting delimiters "
                        "while keeping ordinary explanatory words in order; move audible performance cues to supported "
                        "speech and remove other narration"
                    )
                elif re.search(r"[\r\n\\]", plain_text):
                    message = "Dialogue text cannot contain line breaks or backslashes; separate sentences into bubbles"
                else:
                    message = "Keep one spoken sentence per bubble, with only ending punctuation or emoji after the sentence ending"
                errors.append(
                    {
                        "type": "value_error",
                        "loc": ("bubbles", index, bubble["type"], "text"),
                        "ctx": {"error": ValueError(message)},
                    }
                )
        if errors:
            raise ValidationError.from_exception_data("CompanionDialogue", errors)
        for bubble in values:
            if bubble.get("type") == "text" and isinstance(bubble.get("text"), str):
                bubble["text"] = bubble["text"].strip()
    draft.bubbles = values
    return draft, degraded


def _validate_repair(
    values: list[dict[str, JsonValue]],
    kind: Literal["dialogue", "written"],
    draft: str,
    *,
    media_turn: MediaTurnState,
    references: ReplyReferences = ReplyReferences(),
    topic_cards: Mapping[int, LinkBubble] | None = None,
    used_topic_ids: list[int] | None = None,
    first_archived_mentions: frozenset[int] = frozenset(),
) -> None:
    original, required_topics, required_ids = reply_draft_parts(draft, (topic_cards or {}).keys())
    if required_ids - set(used_topic_ids or ()):
        raise ValueError("A reply repair must preserve authorized topic usage")
    if original is None and not required_topics:
        return
    repaired_topics = [parse_resource_id(b["topic_id"]) for b in values if b.get("type") == "link"]
    missing_cards = (required_ids & first_archived_mentions) - set(required_topics)
    if [topic_id for topic_id in repaired_topics if topic_id not in missing_cards] != required_topics:
        raise ValueError("A reply repair must preserve authorized source cards and their order")
    if original is None:
        return
    if not any(original) and any(bubble.get("type") in ("text", "voice") for bubble in values):
        raise ValueError("A format repair cannot add speech or writing to an empty draft")
    preserve_written = True
    try:
        validate_reply_links(original, kind=kind, references=references)
    except ValidationError:
        # 伪造地址不属于需逐字保留的作品内容；媒体顺序保护仍然适用。
        preserve_written = False
    if (
        kind == "written"
        and preserve_written
        and original
        and all(b.get("type") == "text" and isinstance(b.get("text"), str) for b in original)
        and values[0]["text"] != "".join(b["text"] for b in original)
    ):
        raise ValueError("A written repair must preserve the draft's text, whitespace, and punctuation exactly")
    media_goals: dict[tuple[str, str], str] = {}
    for bubble in original:
        if bubble.get("type") not in ("image", "video") or not isinstance(bubble.get("media_id"), str):
            continue
        try:
            media = resolve_reply_media(media_turn, bubble["media_id"], bubble["type"])
        except ValueError:
            continue
        media_goals[bubble["type"], bubble["media_id"]] = media.goal_id
    goal_counts = Counter(media_goals.values())
    required = [key for key, goal in media_goals.items() if goal_counts[goal] == 1]
    preserved = [(b["type"], b["media_id"]) for b in values if (b.get("type"), b.get("media_id")) in media_goals]
    preserved = [key for key in preserved if key in required]
    if preserved != required:
        raise ValueError("A reply repair must preserve valid media references and order")


def _deliverable_media(media_turn: MediaTurnState, goals: set[str]) -> list[MediaBubble]:
    """每个目标当前可交付的版本（图片取最新就绪版本）；无法解析的目标由后续校验照常报告。"""
    latest: dict[str, MediaBubble] = {}
    for artifact in media_turn.artifacts.values():
        if artifact.goal_id not in goals:
            continue
        try:
            delivered = resolve_reply_media(media_turn, artifact.media_id, artifact.type)
        except ValueError:
            continue
        prior = latest.get(artifact.goal_id)
        if (
            artifact.type == "image"
            and artifact.status in {"failed", "result_unknown"}
            and prior
            and prior.status == "ready"
        ):
            continue
        latest[artifact.goal_id] = delivered
    if latest.keys() != goals:
        raise ValueError("Reply omits generated media or an accepted video task")
    return list(latest.values())


def _bind_speech(bubble: VoiceBubbleInput, index: int, speech_config: ProviderConfig | None) -> SpeechStyle:
    if speech_config is None:
        raise _invalid_performance(index, (), "Voice is unavailable; deliver this dialogue as text")
    try:
        style = bubble.speech.bind(speech_config.provider_name, speech_config.model)
        validate_speech_style(style, speech_config.provider_name, speech_config.model)
    except ValidationError as exc:
        raise ValidationError.from_exception_data(
            "CompanionReplyInput",
            [
                {**error, "loc": (index, "voice", "speech", *error["loc"][1:])}
                for error in exc.errors(include_url=False)
            ],
        ) from exc
    if style.segments and "".join(segment.text for segment in style.segments) != bubble.text:
        raise _invalid_performance(
            index,
            ("segments",),
            "Segment texts must concatenate in order to exactly this bubble's text; keep the spoken words verbatim "
            "and omit markers you cannot place",
        )
    if style.provider == "minimax":
        spoken = False
        for segment_index, segment in enumerate(style.segments):
            if segment.pause is not None and (not spoken or (segment.tag is not None and not segment.text)):
                raise _invalid_performance(
                    index,
                    ("segments", segment_index, "pause"),
                    "A pause must follow spoken words, never the opening word; omit it when punctuation already "
                    "separates the words",
                )
            spoken = spoken or bool(segment.text.strip())
    return style


def _parse_bubbles(
    draft: _ReplyEnvelope,
    *,
    speech_config: ProviderConfig | None,
    voice_id: str,
    language: str,
    media_turn: MediaTurnState,
    references: ReplyReferences,
    topic_cards: Mapping[int, LinkBubble] | None,
    allow_fallback: bool = False,
) -> tuple[CompanionReply, bool]:
    values = draft.bubbles
    degraded = False
    topic_cards = topic_cards or {}
    selected_topics = set(draft.used_topic_ids)
    if selected_topics - topic_cards.keys():
        raise ValueError("A topic reference must come from supplied, authorized source material")
    try:
        source = CompanionReplyInput.model_validate(values)
    except ValidationError as exc:
        if not allow_fallback:
            raise
        _fallback_speech_bubbles(values, exc)
        source = CompanionReplyInput.model_validate(values)
        degraded = True
    validate_reply_links(
        [bubble.model_dump(include={"type", "text"}) for bubble in source.root],
        kind=draft.delivery_kind,
        references=references,
    )
    bubbles: list[TextBubble | VoiceBubble | MediaBubble | LinkBubble] = []
    linked_topics: set[int] = set()
    selected_goals: set[str] = set()
    for index, bubble in enumerate(source.root):
        if isinstance(bubble, LinkBubbleInput):
            if bubble.topic_id not in topic_cards:
                raise ValueError("A link must reference a supplied, authorized topic")
            if bubble.topic_id in linked_topics:
                raise ValueError("A topic can have only one link card in a reply")
            linked_topics.add(bubble.topic_id)
            selected_topics.add(bubble.topic_id)
            bubbles.append(topic_cards[bubble.topic_id].model_copy(deep=True))
            continue
        if isinstance(bubble, MediaBubbleInput):
            delivered = resolve_reply_media(media_turn, bubble.media_id, bubble.type)
            if delivered.goal_id in selected_goals:
                raise ValueError("Select exactly one media version per goal")
            selected_goals.add(delivered.goal_id)
            bubbles.append(delivered)
            continue
        if bubble.type == "text":
            bubbles.append(bubble)
            continue
        try:
            style = _bind_speech(bubble, index, speech_config)
        except ValidationError:
            if not allow_fallback:
                raise
            # 语音输入已经通过结构校验，仅此气泡的演绎不可用。
            values[index] = {"type": "text", "text": values[index]["text"]}
            bubbles.append(TextBubble.model_validate(values[index]))
            degraded = True
            continue
        bubbles.append(VoiceBubble(type="voice", text=bubble.text, speech=style, voice_id=voice_id, language=language))
    if missing_goals := media_turn.required_goals - selected_goals:
        if not allow_fallback:
            raise ValueError("Reply omits generated media or an accepted video task")
        for media in _deliverable_media(media_turn, missing_goals):
            values.append({"type": media.type, "media_id": media.media_id})
            bubbles.append(media)
        degraded = True
    if not bubbles:
        raise ValueError("A user reply requires at least one bubble")
    return CompanionReply(bubbles=bubbles, used_topic_ids=sorted(selected_topics)), degraded


def normalize_incremental_dialogue_bubble(
    bubble: dict[str, JsonValue],
    *,
    speech_config: ProviderConfig | None,
    voice_id: str,
    language: str,
    media_turn: MediaTurnState,
    references: ReplyReferences = ReplyReferences(),
    topic_cards: Mapping[int, LinkBubble] | None = None,
) -> list[dict[str, JsonValue]]:
    if bubble.get("type") not in ("text", "voice"):
        raise ValueError("Only dialogue bubbles can be normalized incrementally")
    draft, _ = decode_companion_reply({"kind": "dialogue", "bubbles": [bubble]}, references=references)
    reply, _ = _parse_bubbles(
        draft,
        speech_config=speech_config,
        voice_id=voice_id,
        language=language,
        media_turn=media_turn,
        references=references,
        topic_cards=topic_cards,
    )
    return [item.model_dump(mode="json") for item in reply.bubbles]


def companion_reply_source(reply: CompanionReply) -> str:
    """从已交付的气泡还原模型输入，剔除服务端绑定的字段。"""
    values: list[dict[str, JsonValue]] = []
    for bubble in reply.bubbles:
        value = bubble.model_dump(mode="json")
        if isinstance(bubble, VoiceBubble):
            value["speech"].pop("provider", None)
            value["speech"].pop("model", None)
            value.pop("voice_id", None)
            value.pop("language", None)
            value.pop("audio", None)
        elif isinstance(bubble, MediaBubble):
            value = {"type": bubble.type, "media_id": bubble.media_id}
        elif isinstance(bubble, LinkBubble):
            value = {"type": bubble.type, "topic_id": bubble.topic_id}
        values.append(value)
    content = json.dumps(values, ensure_ascii=False)
    reply.validate_content(content)
    return content


@dataclass(frozen=True)
class ResolvedCompanionReply:
    """校验阶梯的产物：``text`` 是最终持久化文本，``degraded`` 表示走过演绎降级。"""

    text: str
    reply: CompanionReply | None
    degraded: bool
    source_kind: Literal["dialogue", "written", "recollection"] | None = None
    decision: Literal["silent", "deferred"] | None = None
    followup: DeferredReply | None = None


def resolve_companion_reply(
    text: str,
    *,
    speech_config: ProviderConfig | None,
    voice_id: str,
    language: str,
    allow_silence: bool,
    allow_deferral: bool = False,
    media_turn: MediaTurnState,
    references: ReplyReferences = ReplyReferences(),
    topic_cards: Mapping[int, LinkBubble] | None = None,
    topic_context_at: datetime | None = None,
    first_archived_mentions: frozenset[int] = frozenset(),
    allow_voice_fallback: bool = False,
    repair: CompanionReplyFormatError | None = None,
) -> ResolvedCompanionReply:
    """交付前保留话题、媒体和修正约束。演绎降级只替换失败气泡，随后重做完整校验。"""
    raw_reply = text
    original: dict = {}
    if repair is not None:
        with suppress(ValueError):
            _, parsed = _read_reply(repair.raw_reply)
            if isinstance(parsed, dict):
                original = parsed
    try:
        try:
            raw_reply, draft = _read_reply(text)
        except ValueError:
            if repair is None or not allow_voice_fallback or not repair.speech_only:
                raise
            draft = original
        outcome = draft.get("kind") if isinstance(draft, dict) else None
        original_kind = original.get("kind")
        if (
            repair is not None
            and outcome != original_kind
            and (
                original_kind in ("dialogue", "written", "recollection", "quiet", "defer")
                or (outcome in ("quiet", "defer") and not media_turn.required_goals)
            )
        ):
            raise ValueError("Reply repair must preserve the chosen outcome")
        if outcome in ("quiet", "defer"):
            if outcome == "quiet":
                _QuietReply.model_validate(draft)
                if allow_silence and not media_turn.required_goals:
                    return ResolvedCompanionReply(text="", reply=None, degraded=False, decision="silent")
            else:
                followup = _DeferredReply.model_validate(draft).followup
                if repair is not None:
                    planned = DeferredReply.model_validate(original.get("followup"), strict=False, extra="ignore")
                    if followup != planned:
                        raise ValueError("Reply repair must preserve the original follow-up purpose and delay")
                if allow_deferral and not media_turn.required_goals:
                    return ResolvedCompanionReply(
                        text="", reply=None, degraded=False, decision="deferred", followup=followup
                    )
            if not media_turn.required_goals:
                raise ValueError("The selected outcome is unavailable in this turn")
            # 已受理的媒体仍须交付，不能补写台词。
            envelope = _ReplyEnvelope(kind="dialogue", bubbles=[])
            degraded = True
        else:
            try:
                envelope, degraded = decode_companion_reply(
                    draft, allow_voice_fallback=allow_voice_fallback, references=references
                )
            except ValueError:
                if repair is None or not allow_voice_fallback or not repair.speech_only:
                    raise
                envelope, degraded = decode_companion_reply(original, allow_voice_fallback=True, references=references)

        reply, recovered = _parse_bubbles(
            envelope,
            speech_config=speech_config,
            voice_id=voice_id,
            language=language,
            media_turn=media_turn,
            references=references,
            topic_cards=topic_cards,
            allow_fallback=allow_voice_fallback or outcome in ("quiet", "defer"),
        )
        kind = envelope.delivery_kind
        if reply.used_topic_ids:
            linked = {bubble.topic_id for bubble in reply.bubbles if isinstance(bubble, LinkBubble)}
            missing = (first_archived_mentions & set(reply.used_topic_ids)) - linked
            if kind == "dialogue" and missing:
                raise ValueError(
                    f"Include a link bubble for each of these older topics used here: {sorted(map(str, missing))}"
                )
            reply.topic_context_at = topic_context_at
        if repair is not None:
            _validate_repair(
                envelope.bubbles,
                kind,
                repair.raw_reply,
                media_turn=media_turn,
                references=references,
                topic_cards=topic_cards,
                used_topic_ids=reply.used_topic_ids,
                first_archived_mentions=first_archived_mentions,
            )
        return ResolvedCompanionReply(
            text=json.dumps(envelope.bubbles, ensure_ascii=False),
            reply=reply,
            degraded=degraded or recovered,
            source_kind=None if outcome in ("quiet", "defer") else envelope.kind,
        )
    except ValueError as exc:
        raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=repair is not None) from exc
