"""解析可引用的公开消息。文本和媒体来自原消息，引用不取得另一份资产所有权。"""

import asyncio
import base64
import io
import json
import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from functools import cached_property

from infrastructure.assets import asset_store
from infrastructure.assets.paths import parse_companion_asset_path
from infrastructure.models import id_in
from infrastructure.text import safe_json_loads
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .formatting import message_contains_text
from .models import CALL_RECORD_SUBTYPE, PRIVATE_CHECKPOINT_SUBTYPE, Conversation, Message
from .quote_contracts import MessageQuote, QuoteTarget
from .replies import CompanionReply, LinkBubble, MediaBubble, TextBubble, VoiceBubble
from .snapshots import MessageSnapshot

_PARAGRAPHS = re.compile(r"\r?\n(?:[ \t]*\r?\n)+")
_DIRECTIVE = re.compile(r"^@(file|folder):", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class QuotedContent:
    preview: MessageQuote
    text: str = ""
    image: str | None = None


@dataclass
class _Source:
    row: Message
    bubbles: list[TextBubble | VoiceBubble | LinkBubble | MediaBubble]
    text: str
    attachments: list

    @cached_property
    def paragraphs(self) -> list[str]:
        return [p.strip() for p in _PARAGRAPHS.split(self.text) if p.strip()]

    @cached_property
    def status_bubble_index(self) -> int | None:
        """与客户端 companionMediaSummary 一致，合并后的状态行只有一个可定位的位置。"""
        unknown = failed = None
        has_content = False
        for index, bubble in enumerate(self.bubbles):
            if not isinstance(bubble, MediaBubble):
                has_content = True
            elif bubble.status == "pending":
                return index
            elif bubble.status == "result_unknown":
                if unknown is None:
                    unknown = index
            elif bubble.status == "ready" or bubble.followup_source_id is not None:
                has_content = True
            elif failed is None:
                failed = index
        if unknown is not None:
            return unknown
        return None if has_content else failed

    def targets(self, companion: bool, offset: int) -> Iterator[QuoteTarget]:
        if self.bubbles:
            for index in range(offset, len(self.bubbles)):
                yield QuoteTarget(message_id=self.row.id, part="bubble", index=index)
            return
        split = companion and self.row.role == "user" and not self.row.subtype and len(self.paragraphs) > 1
        count = len(self.paragraphs) if split else 1
        for index in range(offset, count):
            yield QuoteTarget(message_id=self.row.id, part="text" if split else "message", index=index)
        for index in range(max(0, offset - count), len(self.attachments)):
            yield QuoteTarget(message_id=self.row.id, part="attachment", index=index)

    @classmethod
    def read(cls, row: Message) -> "_Source":
        if row.reply_json:
            reply = CompanionReply.from_saved_snapshot(row.reply_json, row.content or "")
            return cls(row, reply.bubbles, "", [])
        if row.content_type != "multimodal_v1":
            return cls(row, [], row.content or "", row.media_json if isinstance(row.media_json, list) else [])
        parts = safe_json_loads(row.content or "", default=[])
        if not isinstance(parts, list):
            return cls(row, [], "", [])
        text = "\n".join(
            p["text"]
            for p in parts
            if isinstance(p, dict) and p.get("type") == "input_text" and isinstance(p.get("text"), str)
        )
        offset = 1 if parts and isinstance(parts[0], dict) and parts[0].get("type") == "input_text" else 0
        return cls(row, [], text, parts[offset:])


def _part(source: _Source, target: QuoteTarget, companion: bool) -> QuotedContent | None:
    row = source.row
    if row.role not in {"user", "assistant", "system"} or row.call_record_id:
        return None
    if row.subtype == PRIVATE_CHECKPOINT_SUBTYPE or (companion and row.subtype == "compress_summary"):
        return None
    if row.subtype == CALL_RECORD_SUBTYPE and row.call_duration_ms is None:
        return None

    def item(kind: str, text: str = "", image: str | None = None) -> QuotedContent:
        preview = MessageQuote.model_validate(
            {
                "target": target,
                "author": "system" if kind == "status" else row.role,
                "kind": kind,
                "timestamp": int(row.created_at.timestamp() * 1000),
                "excerpt": text.strip()[:160],
            }
        )
        if image and not image.startswith(("data:image/", "https://", "http://")):
            owned = parse_companion_asset_path(asset_store.normalize_asset_reference(image))
            if not owned or owned[0] != row.user_id:
                image = None
        return QuotedContent(preview, text, image)

    if bubbles := source.bubbles:
        if target.part == "message":
            for index in range(len(bubbles)):
                part = _part(source, target.model_copy(update={"part": "bubble", "index": index}), companion)
                if part:
                    return QuotedContent(part.preview.model_copy(update={"target": target}), part.text, part.image)
            return None
        if target.part != "bubble" or target.index >= len(bubbles):
            return None
        bubble = bubbles[target.index]
        if isinstance(bubble, MediaBubble):
            if bubble.status != "ready":
                if companion and target.index != source.status_bubble_index:
                    return None
                return item(
                    "status",
                    {"pending": "正在准备作品", "result_unknown": "作品结果待确认", "failed": "没有可查看的作品"}.get(
                        bubble.status, bubble.status
                    ),
                )
            if companion and bubble.followup_source_id is not None:
                return None
            return item(bubble.type, image=bubble.url if bubble.type == "image" else None)
        if isinstance(bubble, LinkBubble):
            return item("link", bubble.title + " " + bubble.url)
        return item("voice" if isinstance(bubble, VoiceBubble) else "text", bubble.text)

    attachments = source.attachments
    if target.part == "attachment":
        if target.index >= len(attachments) or not isinstance(entry := attachments[target.index], dict):
            return None
        kind = str(entry.get("type", "")).removeprefix("input_")
        if kind not in {"image", "video", "audio"}:
            return None
        url = entry.get(kind + "_url") or entry.get("url")
        if not isinstance(url, str) or not url.strip():
            return None
        transcript = entry.get("transcript")
        return item(kind, transcript if isinstance(transcript, str) else "", url if kind == "image" else None)
    if target.part not in {"message", "text"}:
        return None
    if row.subtype == CALL_RECORD_SUBTYPE:
        return item("status", f"通话 {row.call_duration_ms // 1000} s")
    text = source.text
    if row.subtype == "status_media":
        text = ""
    if target.part == "text":
        if not companion or row.role != "user" or row.subtype or target.index >= len(source.paragraphs):
            return None
        text = source.paragraphs[target.index]
    if row.role == "user":
        text = "\n".join(line for line in text.splitlines() if not _DIRECTIVE.match(line.strip()))
    if text.strip():
        return item("status" if row.role == "system" else "text", text)
    if target.part == "message" and attachments:
        first = _part(source, target.model_copy(update={"part": "attachment", "index": 0}), companion)
        if first:
            return QuotedContent(first.preview.model_copy(update={"target": target}), first.text, first.image)
    return None


def _thumbnail(uri: str) -> str | None:
    try:
        with Image.open(io.BytesIO(base64.b64decode(uri.split(",", 1)[1], validate=True))) as source:
            source.thumbnail((112, 112))
            out = io.BytesIO()
            ImageOps.exif_transpose(source).convert("RGB").save(out, format="JPEG", quality=72)
        return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")
    except (ValueError, IndexError, OSError, Image.DecompressionBombError, UnidentifiedImageError):
        return None


async def resolve_quotes(
    db: AsyncSession, conversation_id: int, targets: Iterable[QuoteTarget], *, thumbnails: bool = False
) -> dict[QuoteTarget, QuotedContent]:
    selected = set(targets)
    if not selected:
        return {}
    ids = {target.message_id for target in selected}
    rows = {
        row.id: _Source.read(row)
        for row in await db.scalars(
            select(Message).where(
                Message.conversation_id == conversation_id, id_in(Message.id, ids), Message.call_record_id.is_(None)
            )
        )
    }
    companion = (
        await db.scalar(select(Conversation.system_preset_id).where(Conversation.id == conversation_id)) == "companion"
    )
    result = {}
    for target in selected:
        part = _part(rows[target.message_id], target, companion) if target.message_id in rows else None
        if part is None:
            result[target] = QuotedContent(MessageQuote(target=target, kind="unavailable"))
            continue
        if thumbnails and part.preview.kind == "image":
            uri = part.image or ""
            if uri.startswith("data:"):
                url = await asyncio.to_thread(_thumbnail, uri)
            elif uri.startswith(("https://", "http://")):
                url = uri
            else:
                asset = await asyncio.to_thread(asset_store.resolve_asset_reference, uri)
                url = asset_store.client_asset_url(uri) if asset and asset[1].startswith("image/") else None
            preview = (
                part.preview.model_copy(update={"image_url": url})
                if url
                else MessageQuote(target=target, kind="unavailable")
            )
            part = QuotedContent(preview, part.text, part.image if url else None)
        result[target] = part
    return result


@dataclass(slots=True)
class QuoteSelection:
    target: QuoteTarget | None = None


class QuoteUnavailableError(ValueError):
    pass


async def require_quote_targets(db: AsyncSession, conversation_id: int, targets: Iterable[QuoteTarget]) -> None:
    resolved = await resolve_quotes(db, conversation_id, targets)
    if any(quote.preview.kind == "unavailable" for quote in resolved.values()):
        raise QuoteUnavailableError("引用的原消息已不可用，请重新选择")


def last_selected_quote(
    history: Sequence[MessageSnapshot], source_id: int, call_record_id: int | None
) -> QuoteTarget | None:
    """只恢复原回合实际成功的选择，后续失败的调用不覆盖已选引用。"""
    for row in reversed(history):
        if row.id > source_id and row.role == "tool" and row.call_record_id == call_record_id and row.reply_to_json:
            return QuoteTarget.model_validate(row.reply_to_json)
    return None


async def search_quote_targets(
    db: AsyncSession,
    user_id: int,
    conversation_id: int,
    query: str,
    before_id: int | None,
    part_offset: int | None = None,
) -> dict:
    stmt = (
        select(Message)
        .join(Conversation, Conversation.id == Message.conversation_id)
        .where(
            Conversation.user_id == user_id,
            Message.conversation_id == conversation_id,
            Message.call_record_id.is_(None),
            Message.role.in_(("assistant", "user", "system")),
            Message.subtype.is_distinct_from(PRIVATE_CHECKPOINT_SUBTYPE),
        )
    )
    if query:
        stmt = stmt.where(message_contains_text(query))
    if before_id is not None:
        stmt = stmt.where(Message.id < before_id if part_offset is None else Message.id <= before_id)
    rows = list(await db.scalars(stmt.order_by(Message.id.desc()).limit(16)))
    companion = (
        await db.scalar(select(Conversation.system_preset_id).where(Conversation.id == conversation_id)) == "companion"
    )
    results = []
    for row in rows[:15]:
        source = _Source.read(row)
        start = (part_offset or 0) if row.id == before_id else 0
        for offset, target in enumerate(source.targets(companion, start), start):
            content = _part(source, target, companion)
            if content:
                if len(results) == 48:
                    return {"messages": results, "before_id": str(row.id), "part_offset": offset}
                results.append(
                    {**content.preview.model_dump(mode="json", exclude={"image_url"}), "at": row.created_at.isoformat()}
                )
    return {"messages": results, "before_id": str(rows[14].id) if len(rows) > 15 else None}


async def quote_model_parts(quote: QuotedContent, *, for_reply: bool = False) -> list[dict]:
    info = quote.preview.model_dump(mode="json", exclude={"image_url", "excerpt"})
    info["excerpt"] = quote.text[:6000]
    image = quote.image
    if image and not image.startswith(("data:image/", "https://", "http://")):
        image = await asyncio.to_thread(asset_store.read_valid_image_data_uri, image)
    if quote.preview.kind == "image" and not image:
        info["image_available"] = False
    label = "selected_reply_quote" if for_reply else "quoted_history"
    parts = [{"type": "input_text", "text": json.dumps({label: info}, ensure_ascii=False)}]
    if image:
        parts.append({"type": "input_image", "image_url": image})
    return parts
