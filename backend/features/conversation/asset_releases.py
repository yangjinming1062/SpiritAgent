"""删除历史时同事务释放消息、制作任务及待投递通知的引用。"""

from collections.abc import Iterable

from infrastructure.models import id_in
from runtime.events.queries import invalidate_history_events
from sqlalchemy import case, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.assets.lifecycle import enqueue_asset_cleanup
from features.assets.service import referenced_asset_paths
from features.media.image_jobs import invalidate_image_jobs
from features.media.queries import invalidate_conversation_video_jobs
from features.media.voice_queries import voice_asset_references

from .models import Conversation, Message, MessageAsset, MessageVoiceRef


async def collect_message_asset_releases(
    db: AsyncSession, user_id: int, conversation_ids: Iterable[int], *, from_message_id: int | None = None
) -> set[int]:
    conversations = set(conversation_ids)
    sessions = {str(cid) for cid in conversations} if from_message_id is None else set()
    query = (
        select(Message.id)
        .join(Conversation)
        .where(Conversation.user_id == user_id, id_in(Message.conversation_id, conversations))
    )
    if from_message_id is not None:
        query = query.where(Message.id >= from_message_id)
    # 与入队共享源用户消息锁，终态交付按作业、回复行加锁。
    await db.execute(query.where(Message.role == "user").order_by(Message.id).with_for_update())
    followup = case((Message.media_followup_key.is_not(None), Message.reply_to_json["message_id"].astext))
    rows = await db.execute(query.add_columns(followup))
    message_ids: set[int] = set()
    sources: set[int] = set()
    for message_id, source in rows:
        message_ids.add(message_id)
        if source is not None:
            sources.add(int(source))
    if not message_ids and from_message_id is not None:
        return set()
    # 保存和语音补交已在同一事务维护引用，撤回无需加载整段历史及内联附件。
    assets = select(MessageAsset.asset_id).where(
        MessageAsset.user_id == user_id, id_in(MessageAsset.message_id, message_ids)
    )
    voices = (
        select(MessageVoiceRef.voice_id)
        .where(MessageVoiceRef.user_id == user_id, id_in(MessageVoiceRef.message_id, message_ids))
        .distinct()
    )
    released = await referenced_asset_paths(db, user_id, assets)
    released |= await voice_asset_references(db, user_id, (await db.scalars(voices)).all())
    jobs = await invalidate_conversation_video_jobs(db, user_id, message_ids, sessions)
    await invalidate_image_jobs(db, user_id, message_ids, sessions)
    released.update(jobs.paths)
    released |= await invalidate_history_events(
        db, user_id, message_ids, {str(job_id) for job_id in jobs.job_ids}, sessions, followup_sources=sources
    )
    await enqueue_asset_cleanup(db, user_id, released)
    await db.flush()
    return message_ids
