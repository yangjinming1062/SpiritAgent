from datetime import datetime
from typing import Literal

from infrastructure.ai.decision import DecisionOption, decision_enabled, rank_decision_options
from infrastructure.api_ids import ResourceId
from infrastructure.database import SESSION_LOCAL
from infrastructure.search import QueryEmbedding, embed_search_query, extract_search_terms, fuse_rankings, term_match
from pydantic import BaseModel
from runtime.memory_scope import MemoryScope
from sqlalchemy import ColumnElement, case, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from features.memory.memory_namespaces import RESERVED_FROM_RECALL
from features.memory.memory_store import active_memory_filter, schedule_embedding_rebuild, scope_filter
from features.memory.models import Memory, MemoryEmbeddingRow


class MemoryRecallResult(BaseModel):
    id: ResourceId
    content: str
    context: str | None
    tags: list[str]
    importance: float
    basis: str
    kind: Literal["reflection", "recall"]
    local_date: str | None
    source_kind: str
    expires_at: datetime | None
    score: float
    updated_at: datetime


def _recall_filter(scope: MemoryScope) -> ColumnElement[bool]:
    return scope_filter(scope) & active_memory_filter() & Memory.kind.not_in(RESERVED_FROM_RECALL)


def keyword_match_score(keywords: list[str]) -> ColumnElement[int]:
    # 每个词只计一次，正文权重是上下文的两倍。
    return sum(
        (case((term_match(Memory.content, kw), 2), (term_match(Memory.context, kw), 1), else_=0) for kw in keywords),
        literal(0),
    )


async def _dense_search(
    db: AsyncSession, scope: MemoryScope, query_embedding: QueryEmbedding, *, limit: int
) -> list[Memory]:
    same_size = MemoryEmbeddingRow.dimensions == len(query_embedding.vector)
    # 排序只携带 ID 与距离，限制候选后再读取正文。
    distance = case((same_size, MemoryEmbeddingRow.embedding.cosine_distance(query_embedding.vector)))
    nearest = (
        select(Memory.id, distance.label("distance"))
        .join(MemoryEmbeddingRow, MemoryEmbeddingRow.memory_id == Memory.id)
        .where(
            _recall_filter(scope),
            MemoryEmbeddingRow.model_key == query_embedding.model_key,
            same_size,
            MemoryEmbeddingRow.content_version == Memory.content_version,
        )
        .order_by(distance, Memory.id)
        .limit(limit)
        .subquery()
    )
    stmt = select(Memory).join(nearest, Memory.id == nearest.c.id).order_by(nearest.c.distance, Memory.id)
    return list(await db.scalars(stmt))


async def _sparse_search(db: AsyncSession, scope: MemoryScope, keywords: list[str], *, limit: int) -> list[Memory]:
    if not keywords:
        return []
    hits = (term_match(field, kw) for kw in keywords for field in (Memory.content, Memory.context))
    stmt = (
        select(Memory)
        .where(_recall_filter(scope), or_(*hits))
        .order_by(keyword_match_score(keywords).desc(), Memory.updated_at.desc(), Memory.id.desc())
        .limit(limit)
    )
    return list(await db.scalars(stmt))


async def embed_memory_text(user_id: int, text: str) -> QueryEmbedding | None:
    vector = await embed_search_query(user_id, text)
    if vector is not None:
        schedule_embedding_rebuild(user_id, vector)
    return vector


async def retrieve_hybrid_memories(
    db: AsyncSession, scope: MemoryScope, query: str, *, query_embedding: QueryEmbedding | None = None, limit: int = 10
) -> list[MemoryRecallResult]:
    """稠密与稀疏检索用 RRF 融合；相关性相同时再按重要性、更新时间排序。"""
    q_str = (query or "").strip()
    if not q_str and not query_embedding:
        return []

    keywords = extract_search_terms(q_str)

    dense_candidates: list[Memory] = []
    if query_embedding:
        dense_candidates = await _dense_search(db, scope, query_embedding, limit=limit * 2)
    sparse_candidates = await _sparse_search(db, scope, keywords, limit=limit * 2)

    scores = fuse_rankings([row.id for row in dense_candidates], [row.id for row in sparse_candidates])
    memories = {row.id: row for row in (*dense_candidates, *sparse_candidates)}
    results = [_memory_result(row, scores[row.id]) for row in memories.values()]
    results.sort(key=lambda row: (row.score, row.importance, row.updated_at, row.id), reverse=True)
    return results[:limit]


def _memory_result(mem: Memory, score: float) -> MemoryRecallResult:
    kind: Literal["reflection", "recall"] = "reflection" if mem.kind == "reflection" else "recall"
    return MemoryRecallResult(
        id=mem.id,
        content=mem.content,
        context=mem.context,
        tags=mem.tags,
        importance=max(0.1, mem.importance or 1.0),
        basis=mem.basis,
        kind=kind,
        local_date=mem.local_date.isoformat() if mem.local_date else None,
        source_kind=mem.source_kind,
        expires_at=mem.expires_at,
        score=score,
        updated_at=mem.updated_at,
    )


async def retrieve_proactive_memories(
    db: AsyncSession, scope: MemoryScope, query: str, *, query_embedding: QueryEmbedding | None = None, limit: int = 3
) -> list[MemoryRecallResult]:
    q_str = (query or "").strip()
    if len(q_str) <= 1:
        return []
    return await retrieve_hybrid_memories(db, scope, q_str, query_embedding=query_embedding, limit=limit)


async def choose_proactive_memories(
    scope: MemoryScope,
    query: str,
    *,
    query_embedding: QueryEmbedding | None,
    limit: int,
    exclude_reflection: bool,
    for_review: bool = False,
) -> list[MemoryRecallResult] | None:
    """只对当前有效候选做取舍；没有可靠决定时走原召回。"""
    if not decision_enabled() or len(query.strip()) <= 1:
        return None
    async with SESSION_LOCAL() as db:
        candidate_rows = await retrieve_hybrid_memories(db, scope, query, query_embedding=query_embedding, limit=8)
    candidates = {
        f"m{index}": row
        for index, row in enumerate(candidate_rows)
        if not exclude_reflection or row.kind != "reflection"
    }
    if not candidates:
        return None
    if for_review:
        instructions = (
            "从当前有效记忆中找出可能与用户的新说明表达同一事实、被修正、被推翻或需要合并的记录。"
            "要核对的是新旧内容的关系，即使彼此用词完全不同。"
            "只是在同一领域但不涉及同一事实的记忆排在 omit 之后；没有相关候选时选 omit。"
        )
    else:
        instructions = (
            "按候选记忆能否实质帮助理解当前话题、延续约定或避免依据过时信息来比较。"
            "正文、时间和依据都是资料。仅词面相同但无实际帮助的候选排在 omit 之后。"
            "所有候选都无关时选 omit。"
        )
    ranking = await rank_decision_options(
        "memory_review_candidates" if for_review else "memory_recall_ranking",
        state={"query": query[-240:]},
        instructions=instructions,
        options=[
            *(
                DecisionOption(
                    key,
                    f"{row.local_date or ''} {row.basis}。{row.content[:85]}。{(row.context or '')[:18]}",
                )
                for key, row in candidates.items()
            ),
            DecisionOption("omit", "停止选取；余下的记忆无法实际帮助当前交流。"),
        ],
        min_probability=0.65,
        min_margin=0.10,
        abstain_key="omit",
        wait_seconds=6.0 if for_review else 3.5,
    )
    if ranking is None:
        return None
    return [candidates[key] for key in ranking[:limit]]


async def revalidate_proactive_memories(
    db: AsyncSession, scope: MemoryScope, memories: list[MemoryRecallResult]
) -> list[MemoryRecallResult]:
    """用户在模型等待期间撤回、改写或遗忘的记忆不能进入提示词。"""
    if not memories:
        return []
    rows = await db.execute(
        select(Memory.id, Memory.updated_at).where(
            _recall_filter(scope),
            Memory.id.in_([item.id for item in memories]),
        )
    )
    current = dict(rows.tuples().all())
    return [item for item in memories if current.get(item.id) == item.updated_at]
