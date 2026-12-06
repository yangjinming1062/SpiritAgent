"""持久认领统一任务执行，并接续已有业务工作。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "004"
down_revision: str | None = "003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "durable_work_items",
        sa.Column("id", sa.BigInteger(), sa.Identity(), primary_key=True),
        sa.Column("kind", sa.String(48), nullable=False),
        sa.Column("user_id", sa.BigInteger(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("subject_id", sa.BigInteger(), nullable=False),
        sa.Column("key", sa.String(80), nullable=False),
        sa.Column("payload", postgresql.JSONB(none_as_null=True)),
        sa.Column("state", sa.String(16), server_default="pending", nullable=False),
        sa.Column("not_before", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("lease_token", sa.String(32)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("attempt", sa.Integer(), server_default="0", nullable=False),
        sa.Column("effects_started", sa.Boolean(), server_default=sa.text("false"), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("error", sa.String(512)),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("user_id", "id", name="uq_durable_work_items_owner_id"),
        sa.UniqueConstraint("kind", "user_id", "subject_id", "key", name="uq_durable_work_identity"),
        sa.CheckConstraint(
            "state IN ('pending','leased','retry','held','succeeded','failed','cancelled','uncertain')",
            name="work_state",
        ),
        sa.CheckConstraint(
            "(state = 'leased' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)"
            " OR (state <> 'leased' AND lease_token IS NULL AND lease_until IS NULL)",
            name="work_lease",
        ),
    )
    for name, predicate in (
        ("uq_durable_work_pending", "state = 'pending'"),
        ("uq_durable_work_active", "state IN ('leased', 'retry')"),
    ):
        op.create_index(
            name,
            "durable_work_items",
            ["kind", "user_id", "subject_id"],
            unique=True,
            postgresql_where=sa.text(predicate),
        )
    op.create_index(
        "ix_durable_work_ready",
        "durable_work_items",
        ["kind", "not_before", "id"],
        postgresql_where=sa.text("state IN ('pending', 'retry')"),
    )
    op.create_index(
        "ix_durable_work_lease", "durable_work_items", ["lease_until"], postgresql_where=sa.text("state = 'leased'")
    )
    op.create_index("ix_durable_work_items_user_id", "durable_work_items", ["user_id"])

    op.execute("""
        INSERT INTO durable_work_items (kind, user_id, subject_id, key, payload, not_before)
        SELECT 'media.video', j.user_id, j.id, j.id::text,
            jsonb_strip_nulls(jsonb_build_object('library_work_id', j.library_work_id)),
            COALESCE(j.not_before, now())
        FROM jobs j JOIN video_gen_jobs v ON v.id = j.id
        WHERE j.kind = 'media.video' AND j.state IN ('queued', 'running', 'unknown')
            AND v.cleanup_requested_at IS NULL
    """)
    op.execute("""
        INSERT INTO durable_work_items (kind, user_id, subject_id, key, payload, state, not_before)
        SELECT 'visual.generate', j.user_id, j.id, j.id::text,
            jsonb_strip_nulls(jsonb_build_object('library_work_id', j.library_work_id)),
            CASE WHEN j.state = 'paused' AND
                (j.stage <> 'recovery_pending' OR j.checkpoint->>'paused_by_user' = 'true')
                THEN 'held' ELSE 'pending' END,
            COALESCE(j.not_before, now())
        FROM jobs j JOIN visual_jobs v ON v.id = j.id
        WHERE j.kind = 'visual.generate' AND j.state IN ('queued', 'running', 'paused') AND NOT j.cancel_requested
    """)
    op.execute("""
        INSERT INTO durable_work_items (kind, user_id, subject_id, key, not_before)
        SELECT 'life.step', user_id, id, id::text,
            CASE WHEN state = 'planned' THEN COALESCE(not_before, now()) ELSE now() END
        FROM life_steps
        WHERE action_json IS NOT NULL AND
              (state IN ('planned', 'unknown') OR (state = 'running' AND disposition = 'executing'))
    """)
    op.execute("""
        INSERT INTO durable_work_items (kind, user_id, subject_id, key)
        SELECT 'life.episode.media', user_id, id, id::text
        FROM life_episode_media
        WHERE source = 'generated' AND
              (state IN ('queued', 'running') OR (state = 'unknown' AND kind = 'video' AND job_id IS NOT NULL))
    """)


def downgrade() -> None:
    raise NotImplementedError("004 is a forward-only data migration")
