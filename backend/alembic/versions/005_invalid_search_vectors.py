"""清理无法计算余弦距离的派生向量，保留检索正文以便补建。"""

from alembic import op

revision: str = "005"
down_revision: str | None = "004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # pgvector 在 float32 中对分量平方求和，范数须留出两端余量。
    invalid = "vector_norm(embedding) NOT BETWEEN power(2::double precision, -63) AND power(2::double precision, 63)"
    op.execute(f"DELETE FROM memory_embeddings WHERE {invalid}")
    for table in ("diary_search_index", "life_event_search_index"):
        op.execute(
            f"UPDATE {table} SET embedding = NULL, model_key = NULL, dimensions = NULL, embedded_hash = NULL "
            f"WHERE embedding IS NOT NULL AND {invalid}"
        )


def downgrade() -> None:
    raise NotImplementedError("005 is a forward-only data migration")
