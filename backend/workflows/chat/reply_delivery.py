import json
import re
from collections import Counter
from collections.abc import Collection, Iterable, Mapping
from contextlib import suppress
from copy import deepcopy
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
)
from features.conversation.reply_media import resolve_reply_media
from features.media.turn_state import MediaArtifact, MediaTurnState
from infrastructure.ai.providers.base import ProviderConfig
from infrastructure.ai.providers.speech_style import speech_performance_schema, validate_speech_style
from infrastructure.ai.speech_contracts import SpeechSegment
from infrastructure.api_ids import ResourceId, parse_resource_id
from infrastructure.text import resolve_prompt_text
from pydantic import BaseModel, ConfigDict, Field, JsonValue, TypeAdapter, ValidationError

from workflows.chat.prompts import (
    COMPANION_DIALOGUE_FIELD_GUIDANCES,
    COMPANION_REPAIR_TEXT_FIELD_GUIDANCES,
    COMPANION_WRITTEN_FIELD_GUIDANCES,
)
from workflows.chat.reply_links import ReplyReferences, reference_spans, validate_reply_links
from workflows.chat.turn_errors import CompanionReplyFormatError


class OmittedMediaError(ValueError):
    """回复遗漏了本回合已生成的媒体；``missing`` 是按生成顺序排列的 (类型, media_id)。"""

    def __init__(self, missing: list[tuple[str, str]]) -> None:
        super().__init__("Reply omits generated media or an accepted video task")
        self.missing = missing


class _ReplyEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["dialogue", "written", "recollection"]
    bubbles: list[dict[str, JsonValue]]
    used_topic_ids: list[Annotated[ResourceId, Field(gt=0, strict=True)]] = Field(default_factory=list)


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
_ABBREVIATION = re.compile(r"\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|(?:[A-Z]\.)+[A-Z])\.$", re.IGNORECASE)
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


def normalize_companion_reply_content(raw: str) -> str:
    """只恢复完整响应的 JSON 外层与闭合符，不改字符串内容或抽取夹在正文中的 JSON。"""
    content = unwrap_companion_reply_fence(raw)
    try:
        json.loads(content)
    except RecursionError:
        return content
    except ValueError:
        stripped = content.strip()
        if not stripped.startswith("{") or not stripped.endswith("}"):
            return content
        closers: list[str] = []
        output: list[str] = []
        in_string = escaped = False
        for index, char in enumerate(stripped):
            if in_string:
                output.append(char)
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    in_string = False
            elif char == '"':
                in_string = True
                output.append(char)
            elif char in "{[":
                closers.append("}" if char == "{" else "]")
                output.append(char)
            elif char == "," and closers and closers[-1] == "}" and "]" in closers:
                if stripped[index + 1 :].lstrip().startswith("{"):
                    while closers[-1] != "]":
                        output.append(closers.pop())
                output.append(char)
            elif char in "}]":
                if not closers or char not in closers:
                    return content
                while closers[-1] != char:
                    output.append(closers.pop())
                output.append(closers.pop())
            else:
                output.append(char)
        if in_string or closers:
            return content
        repaired = "".join(output)
        try:
            json.loads(repaired)
        except (ValueError, RecursionError):
            return content
        return repaired
    return content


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
        values = json.loads(normalize_companion_reply_content(raw))
    except (ValueError, RecursionError):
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
    references = reference_spans(text)
    return [
        match
        for match in _SENTENCE_END.finditer(text)
        if not any(start <= match.start() < end for start, end in references)
        and (match[0] != "." or not _ABBREVIATION.search(text[: match.end()]))
    ]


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
    if bubble.get("type") not in {"text", "voice"} or not isinstance(bubble.get("text"), str):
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
        child = {**deepcopy(bubble), "text": part}
        if grouped is not None:
            performance = {key: value for key, value in speech.items() if key != "segments"}
            performance["segments"] = grouped[position] or [{"text": part}]
            child["speech"] = performance
        bubbles.append(child)
    return bubbles


def _fallback_speech_bubbles(values: object, error: ValidationError) -> list[dict]:
    paths = [item["loc"] for item in error.errors()]
    if (
        not isinstance(values, list)
        or not paths
        or not all(len(path) >= 3 and isinstance(path[0], int) and path[1:3] == ("voice", "speech") for path in paths)
    ):
        raise error
    values = list(values)
    for index in {path[0] for path in paths}:
        bubble = values[index]
        if not isinstance(bubble, dict) or bubble.get("type") != "voice":
            raise error
        values[index] = {"type": "text", "text": bubble.get("text")}
    return values


def decode_companion_reply(
    raw: str, *, allow_voice_fallback: bool = False, references: ReplyReferences = ReplyReferences()
) -> tuple[str, Literal["dialogue", "written"], list[int]]:
    """模型类型标记只用于交付校验；持久化继续使用原气泡数组契约。"""
    # 演绎与媒体在数组协议中校验，保留按 speech 字段降级的边界。
    draft = _ReplyEnvelope.model_validate_json(raw)
    if len(set(draft.used_topic_ids)) != len(draft.used_topic_ids):
        raise ValueError("Topic references must be unique")
    # 分句前核对完整地址，防止查询串中的问号被拆开后丢失校验依据。
    delivery_kind: Literal["dialogue", "written"] = "written" if draft.kind == "written" else "dialogue"
    validate_reply_links(draft.bubbles, kind=delivery_kind, references=references)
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
                fallback = _fallback_speech_bubbles(draft.bubbles, exc)
                parts = _split_dialogue_bubble(fallback[index], index)
            values.extend(parts)
        errors = []
        for index, bubble in enumerate(values):
            if bubble.get("type") not in {"text", "voice"} or not isinstance(bubble.get("text"), str):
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
    return json.dumps(values, ensure_ascii=False), delivery_kind, draft.used_topic_ids


def validate_companion_reply_repair(
    content: str,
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
    values = json.loads(content)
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
        if bubble.get("type") not in {"image", "video"} or not isinstance(bubble.get("media_id"), str):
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


def _deliverable_media(media_turn: MediaTurnState, goals: set[str]) -> list[tuple[str, str]]:
    """每个目标当前可交付的版本（图片取最新就绪版本）；无法解析的目标由后续校验照常报告。"""
    latest: dict[str, MediaArtifact] = {}
    for artifact in media_turn.artifacts.values():
        if artifact.goal_id not in goals:
            continue
        try:
            resolve_reply_media(media_turn, artifact.media_id, artifact.type)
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
        latest[artifact.goal_id] = artifact
    return [(artifact.type, artifact.media_id) for artifact in latest.values()]


def parse_companion_reply(
    raw: str,
    *,
    speech_config: ProviderConfig | None,
    voice_id: str,
    language: str,
    allow_silence: bool,
    media_turn: MediaTurnState,
    references: ReplyReferences = ReplyReferences(),
    kind: Literal["dialogue", "written"] = "dialogue",
    topic_cards: Mapping[int, LinkBubble] | None = None,
    used_topic_ids: list[int] | None = None,
) -> CompanionReply | None:
    topic_cards = topic_cards or {}
    selected_topics = set(used_topic_ids or ())
    if selected_topics - topic_cards.keys():
        raise ValueError("A topic reference must come from supplied, authorized source material")
    source = CompanionReplyInput.model_validate_json(raw)
    validate_reply_links(
        [bubble.model_dump(include={"type", "text"}) for bubble in source.root], kind=kind, references=references
    )
    if not source.root:
        if allow_silence and not media_turn.required_goals:
            return None
        if media_turn.required_goals and (missing := _deliverable_media(media_turn, media_turn.required_goals)):
            raise OmittedMediaError(missing)
        raise ValueError("A user reply requires at least one bubble")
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
            for segment_index, segment in enumerate(style.segments):
                if segment.pause is not None and (
                    not "".join(s.text for s in style.segments[:segment_index]).strip()
                    or (segment.tag is not None and segment.text == "")
                ):
                    raise _invalid_performance(
                        index,
                        ("segments", segment_index, "pause"),
                        "A pause must follow spoken words, never the opening word; omit it when punctuation already "
                        "separates the words",
                    )
        bubbles.append(VoiceBubble(type="voice", text=bubble.text, speech=style, voice_id=voice_id, language=language))
    if missing_goals := media_turn.required_goals - selected_goals:
        raise OmittedMediaError(_deliverable_media(media_turn, missing_goals))
    return CompanionReply(bubbles=bubbles, used_topic_ids=sorted(selected_topics))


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
    """Normalize one closed dialogue bubble with the same rules as terminal delivery."""
    if bubble.get("type") not in {"text", "voice"}:
        raise ValueError("Only dialogue bubbles can be normalized incrementally")
    raw = json.dumps({"kind": "dialogue", "bubbles": [bubble]}, ensure_ascii=False)
    content, kind, used_topic_ids = decode_companion_reply(raw, references=references)
    reply = parse_companion_reply(
        content,
        speech_config=speech_config,
        voice_id=voice_id,
        language=language,
        allow_silence=False,
        media_turn=media_turn,
        references=references,
        kind=kind,
        topic_cards=topic_cards,
        used_topic_ids=used_topic_ids,
    )
    if reply is None:
        return []
    return [item.model_dump(mode="json") for item in reply.bubbles]


def companion_reply_source(reply: CompanionReply) -> str:
    """Serialize the legal model-input form of a validated delivery reply."""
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


def fallback_companion_voice_reply(
    raw: str,
    *,
    speech_config: ProviderConfig | None,
    voice_id: str,
    language: str,
    allow_silence: bool,
    media_turn: MediaTurnState,
    references: ReplyReferences = ReplyReferences(),
    kind: Literal["dialogue", "written"] = "dialogue",
    topic_cards: Mapping[int, LinkBubble] | None = None,
    used_topic_ids: list[int] | None = None,
) -> tuple[str, CompanionReply | None]:
    """恢复预算耗尽后的最后降级：演绎无效的气泡转为原台词，遗漏的已生成媒体按生成顺序补在末尾；其余内容仍须通过完整校验。"""
    values = json.loads(raw)
    while True:
        try:
            return raw, parse_companion_reply(
                raw,
                speech_config=speech_config,
                voice_id=voice_id,
                language=language,
                allow_silence=allow_silence,
                media_turn=media_turn,
                references=references,
                kind=kind,
                topic_cards=topic_cards,
                used_topic_ids=used_topic_ids,
            )
        except ValidationError as exc:
            values = _fallback_speech_bubbles(values, exc)
            raw = json.dumps(values, ensure_ascii=False)
        except OmittedMediaError as exc:
            if not exc.missing or not isinstance(values, list):
                raise
            values = [*values, *({"type": media_type, "media_id": media_id} for media_type, media_id in exc.missing)]
            raw = json.dumps(values, ensure_ascii=False)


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
    """结构化回复的唯一校验阶梯：解码 → 演绎降级重解码 → 完整解析 → 恢复预算后降级 → 修正保护校验。

    修正轮（``repair`` 非空）只在原草稿的失败局限于演绎字段时保留完整台词；正文、媒体与修正保护
    仍按同一路径校验。任一级失败统一抛 CompanionReplyFormatError，调用方只负责记录诊断与决定重试。
    """
    raw_reply = normalize_companion_reply_content(text)
    draft = None
    with suppress(ValueError, RecursionError):
        draft = json.loads(raw_reply)
    kind_value = draft.get("kind") if isinstance(draft, dict) else None
    original: dict = {}
    if repair is not None:
        with suppress(ValueError, RecursionError):
            parsed = json.loads(normalize_companion_reply_content(repair.raw_reply))
            if isinstance(parsed, dict):
                original = parsed
        original_kind = original.get("kind")
        if kind_value != original_kind and (
            original_kind in ("dialogue", "written", "recollection", "quiet", "defer")
            or (kind_value in ("quiet", "defer") and not media_turn.required_goals)
        ):
            raise CompanionReplyFormatError(
                ValueError("Reply repair must preserve the chosen outcome"), raw_reply, repair_attempt=True
            )
    if kind_value in ("quiet", "defer"):
        try:
            if media_turn.required_goals:
                # 已受理的媒体仍须交付。静默决定不能生成额外台词。
                content, media_reply = fallback_companion_voice_reply(
                    "[]",
                    speech_config=speech_config,
                    voice_id=voice_id,
                    language=language,
                    allow_silence=False,
                    media_turn=media_turn,
                )
                return ResolvedCompanionReply(text=content, reply=media_reply, degraded=True)
            if kind_value == "quiet" and allow_silence:
                _QuietReply.model_validate(draft)
                return ResolvedCompanionReply(text="", reply=None, degraded=False, decision="silent")
            if kind_value == "defer" and allow_deferral:
                followup = _DeferredReply.model_validate(draft).followup
                if repair is not None:
                    # 容许可还原的格式差异，目的和等待时长都必须来自原稿。
                    planned = DeferredReply.model_validate(original.get("followup"), strict=False, extra="ignore")
                    if followup != planned:
                        raise ValueError("Reply repair must preserve the original follow-up purpose and delay")
                return ResolvedCompanionReply(
                    text="", reply=None, degraded=False, decision="deferred", followup=followup
                )
            raise ValueError("The selected outcome is unavailable in this turn")
        except ValueError as exc:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=repair is not None) from exc
    try:
        text, kind, used_topic_ids = decode_companion_reply(
            raw_reply, allow_voice_fallback=allow_voice_fallback, references=references
        )
    except ValueError as exc:
        if repair is None or not allow_voice_fallback or not repair.speech_only:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=repair is not None) from exc
        # 原草稿仅演绎无效时可保留完整台词；正文、媒体与修正保护仍走同一路径。
        try:
            text, kind, used_topic_ids = decode_companion_reply(
                normalize_companion_reply_content(repair.raw_reply),
                allow_voice_fallback=True,
                references=references,
            )
        except ValueError:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=True) from exc
    degraded = False
    try:
        reply = parse_companion_reply(
            text,
            speech_config=speech_config,
            voice_id=voice_id,
            language=language,
            allow_silence=False,
            media_turn=media_turn,
            references=references,
            kind=kind,
            topic_cards=topic_cards,
            used_topic_ids=used_topic_ids,
        )
    except ValueError as exc:
        if not allow_voice_fallback:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=repair is not None) from exc
        try:
            text, reply = fallback_companion_voice_reply(
                text,
                speech_config=speech_config,
                voice_id=voice_id,
                language=language,
                allow_silence=False,
                media_turn=media_turn,
                references=references,
                kind=kind,
                topic_cards=topic_cards,
                used_topic_ids=used_topic_ids,
            )
        except ValueError:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=repair is not None) from exc
        degraded = True
    if reply is not None and reply.used_topic_ids:
        linked = {bubble.topic_id for bubble in reply.bubbles if isinstance(bubble, LinkBubble)}
        missing = (first_archived_mentions & set(reply.used_topic_ids)) - linked
        if kind == "dialogue" and missing:
            raise CompanionReplyFormatError(
                ValueError(
                    f"Include a link bubble for each of these older topics used here: {sorted(map(str, missing))}"
                ),
                raw_reply,
                repair_attempt=repair is not None,
            )
        reply.topic_context_at = topic_context_at
    if repair is not None:
        try:
            validate_companion_reply_repair(
                text,
                kind,
                repair.raw_reply,
                media_turn=media_turn,
                references=references,
                topic_cards=topic_cards,
                used_topic_ids=reply.used_topic_ids if reply else [],
                first_archived_mentions=first_archived_mentions,
            )
        except ValueError as exc:
            raise CompanionReplyFormatError(exc, raw_reply, repair_attempt=True) from exc
    return ResolvedCompanionReply(
        text=text, reply=reply, degraded=degraded, source_kind="recollection" if kind_value == "recollection" else kind
    )
