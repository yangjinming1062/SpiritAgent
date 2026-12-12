"""批量读取证据并保存必要修订；列表只读取当前内容。"""

from collections.abc import Sequence
from datetime import datetime
from typing import Any

from infrastructure.models import id_in
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from .contracts import MemoryEvidence, MemoryRecord, MemorySummary
from .models import (
    MEMORY_REVISION_LIMIT,
    Memory,
    MemoryEmbeddingRow,
    MemoryEvidenceRow,
    MemoryFingerprint,
    MemoryRevision,
)


def memory_record(row: Memory, evidence: Sequence[MemoryEvidence] = ()) -> MemoryRecord:
    return MemoryRecord(**MemorySummary.model_validate(row).model_dump(), evidence=list(evidence))


async def load_evidence(db: AsyncSession, memory_ids: Sequence[int]) -> dict[int, list[MemoryEvidence]]:
    result: dict[int, list[MemoryEvidence]] = {key: [] for key in memory_ids}
    if not memory_ids:
        return result
    rows = await db.scalars(
        select(MemoryEvidenceRow).where(id_in(MemoryEvidenceRow.memory_id, memory_ids)).order_by(MemoryEvidenceRow.id)
    )
    for row in rows:
        result[row.memory_id].append(
            MemoryEvidence(
                fingerprint=row.fingerprint,
                message_id=row.message_id,
                quote=row.quote,
                stance=row.stance,
                created_at=row.source_created_at.isoformat(),
                source_unavailable=True if row.message_id is None else None,
            )
        )
    return result


async def replace_evidence(db: AsyncSession, changes: Sequence[tuple[Memory, list[MemoryEvidence]]]) -> None:
    forgotten = [row.id for row, _ in changes if row.status == "forgotten"]
    retained = [row.id for row, _ in changes if row.status != "forgotten"]
    await clear_memory_details(db, forgotten, suppress=True)
    await clear_memory_details(db, retained, suppress=False, keep_revisions=True)
    rows = []
    fingerprints = []
    for memory, evidence in changes:
        for item in evidence:
            if item.quote is None or item.stance is None or item.created_at is None:
                raise ValueError("Original memory evidence is incomplete")
            fingerprints.append(
                {
                    "user_id": memory.user_id,
                    "system_preset_id": memory.system_preset_id,
                    "memory_id": memory.id,
                    "fingerprint": item.fingerprint,
                    "suppressed": memory.status == "forgotten",
                }
            )
            if memory.status == "forgotten":
                continue
            rows.append(
                {
                    "user_id": memory.user_id,
                    "memory_id": memory.id,
                    "message_id": item.message_id,
                    "fingerprint": item.fingerprint,
                    "quote": item.quote,
                    "stance": item.stance,
                    "source_created_at": datetime.fromisoformat(item.created_at),
                }
            )
    if rows:
        await db.execute(insert(MemoryEvidenceRow), rows)
    if fingerprints:
        await db.execute(
            insert(MemoryFingerprint).on_conflict_do_nothing(constraint="uq_memory_fingerprint_source"),
            fingerprints,
        )


async def save_revisions(db: AsyncSession, revisions: list[dict[str, Any]]) -> None:
    if not revisions:
        return
    await db.execute(insert(MemoryRevision).on_conflict_do_nothing(constraint="uq_memory_revision_version"), revisions)
    ids = {revision["memory_id"] for revision in revisions}
    ranked = (
        select(
            MemoryRevision.id,
            func.row_number()
            .over(partition_by=MemoryRevision.memory_id, order_by=MemoryRevision.content_version.desc())
            .label("position"),
        )
        .where(id_in(MemoryRevision.memory_id, ids))
        .subquery()
    )
    await db.execute(
        delete(MemoryRevision).where(
            MemoryRevision.id.in_(select(ranked.c.id).where(ranked.c.position > MEMORY_REVISION_LIMIT))
        )
    )


async def clear_memory_details(
    db: AsyncSession, memory_ids: Sequence[int], *, suppress: bool, keep_revisions: bool = False
) -> None:
    if not memory_ids:
        return
    if suppress:
        await db.execute(
            update(MemoryFingerprint).where(id_in(MemoryFingerprint.memory_id, memory_ids)).values(suppressed=True)
        )
    models = (
        (MemoryEvidenceRow, MemoryEmbeddingRow)
        if keep_revisions
        else (MemoryEvidenceRow, MemoryRevision, MemoryEmbeddingRow)
    )
    for model in models:
        await db.execute(delete(model).where(id_in(model.memory_id, memory_ids)))
