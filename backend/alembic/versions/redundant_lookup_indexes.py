"""反馈与记忆修订的查询复用现有唯一约束索引。"""

from alembic import op

revision: str = "0003"
down_revision: str = "0002"
branch_labels: tuple[str, ...] | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.drop_index("ix_companion_topic_feedback_topic_id", table_name="companion_topic_feedback")
    op.drop_index("ix_memory_revisions_memory", table_name="memory_revisions")


def downgrade() -> None:
    op.create_index("ix_companion_topic_feedback_topic_id", "companion_topic_feedback", ["topic_id"])
    op.create_index("ix_memory_revisions_memory", "memory_revisions", ["memory_id", "content_version"])
