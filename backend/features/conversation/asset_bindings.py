"""消息保存时登记活文件引用；正文只保留展示与模型输入所需快照。"""

from collections import defaultdict
from collections.abc import Collection

from infrastructure.models import id_in
from sqlalchemy import BigInteger, delete, func, inspect, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, insert
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.lifecycle import enqueue_asset_cleanup
from features.assets.references import message_asset_paths
from features.assets.service import asset_id_for_path, ensure_assets_in_session, referenced_asset_paths
from features.media.voice_queries import resolve_custom_voice_references

from .models import Message, MessageAsset, MessageVoiceRef

_FIELDS = ("content", "content_type", "role", "tool_calls", "media_json", "reply_json")


def message_voice_references(reply: object) -> set[str]:
    if not isinstance(reply, dict) or not isinstance(reply.get("bubbles"), list):
        return set()
    return {
        bubble["voice_id"]
        for bubble in reply["bubbles"]
        if isinstance(bubble, dict) and bubble.get("type") == "voice" and isinstance(bubble.get("voice_id"), str)
    }


async def sync_message_assets(db: AsyncSession) -> None:
    owners: dict[int, list[tuple[Message, set[str], bool]]] = defaultdict(list)
    voice_changes: dict[int, list[tuple[Message, set[str], bool]]] = defaultdict(list)
    for row in db.new | db.dirty:
        if not isinstance(row, Message):
            continue
        state = inspect(row)
        if not state.pending and not any(state.attrs[field].history.has_changes() for field in _FIELDS):
            continue
        owners[row.user_id].append((row, message_asset_paths(row, row.user_id), state.pending))
        history = state.attrs.reply_json.history
        if state.pending or history.has_changes():
            current = message_voice_references(row.reply_json)
            previous = message_voice_references(history.deleted[0]) if history.deleted else None
            if state.pending or current != previous:
                voice_changes[row.user_id].append((row, current, state.pending))
    if not owners:
        return
    await db.flush()
    for user_id, records in owners.items():
        voice_records = voice_changes.get(user_id, [])
        existing = [row.id for row, _, created in records if not created]
        if existing:
            await db.execute(
                delete(MessageAsset).where(MessageAsset.user_id == user_id, id_in(MessageAsset.message_id, existing))
            )
        changed = [row.id for row, _, created in voice_records if not created]
        if changed:
            await db.execute(
                delete(MessageVoiceRef).where(
                    MessageVoiceRef.user_id == user_id, id_in(MessageVoiceRef.message_id, changed)
                )
            )
        await bind_message_references(
            db,
            user_id,
            {row.id: values for row, values, _ in records if values},
            {row.id: values for row, values, _ in voice_records if values},
        )


async def bind_message_references(
    db: AsyncSession, user_id: int, paths: dict[int, set[str]], references: dict[int, set[str]]
) -> None:
    """新消息、派生和改写共用文件登记、音色归属校验及关联写入。"""
    voices = await resolve_custom_voice_references(
        db, user_id, {reference for values in references.values() for reference in values}
    )
    assets = await ensure_assets_in_session(
        db, user_id, {p for values in paths.values() for p in values} | set(voices.asset_paths)
    )
    if paths:
        await db.execute(
            insert(MessageAsset),
            [
                {"user_id": user_id, "message_id": mid, "asset_id": assets[path]}
                for mid, values in paths.items()
                for path in sorted(values)
            ],
        )
    bindings = [
        {"user_id": user_id, "message_id": mid, "voice_id": voices.identities[ref]}
        for mid, values in references.items()
        for ref in sorted(values)
        if ref in voices.identities
    ]
    if bindings:
        await db.execute(insert(MessageVoiceRef), bindings)


async def commit_conversation(db: AsyncSession) -> None:
    await sync_message_assets(db)
    await db.commit()


async def bind_message_audio(db: AsyncSession, message: Message, path: str, previous: str | None) -> None:
    """单泡提交只交接该音频，其他历史气泡的文件可能也正待修复。调用方持有消息行锁。"""
    user_id = message.user_id
    assets = await ensure_assets_in_session(db, user_id, [path])
    await db.execute(
        insert(MessageAsset)
        .values(user_id=user_id, message_id=message.id, asset_id=assets[path])
        .on_conflict_do_nothing(constraint="uq_message_asset")
    )
    if previous and previous != path and previous not in message_asset_paths(message, user_id):
        old_id = await asset_id_for_path(db, user_id, previous)
        if old_id is not None:
            await db.execute(
                delete(MessageAsset).where(MessageAsset.message_id == message.id, MessageAsset.asset_id == old_id)
            )
        await enqueue_asset_cleanup(db, user_id, [previous])


async def flush_conversation(db: AsyncSession) -> None:
    await sync_message_assets(db)
    await db.flush()


async def message_binding_paths(db: AsyncSession, user_id: int, candidates: set[int] | None = None) -> set[str]:
    ids = select(MessageAsset.asset_id).where(MessageAsset.user_id == user_id)
    return await referenced_asset_paths(db, user_id, ids, candidates=candidates)


async def used_message_voice_ids(db: AsyncSession, user_id: int, candidates: Collection[int]) -> set[int]:
    """用候选 ID 做索引存在性检查，避免读取重复的历史引用。"""
    if not candidates:
        return set()
    voices = func.unnest(literal(list(candidates), type_=ARRAY(BigInteger))).table_valued("id").render_derived()
    used = (
        select(MessageVoiceRef.id)
        .where(MessageVoiceRef.user_id == user_id, MessageVoiceRef.voice_id == voices.c.id)
        .exists()
    )
    return set(await db.scalars(select(voices.c.id).where(used)))
