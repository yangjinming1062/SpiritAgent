"""移除视频队列管理字段，结算无法续查的远端提交。"""

from alembic import op

revision: str = "003"
down_revision: str | None = "002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        UPDATE provider_attempts
        SET state = 'stopped', provider_task_id = NULL, request_json = NULL,
            error_reason = 'submission_unconfirmed', error_status_code = NULL,
            error_message = '视频提交结果无法确认，未取得远端任务 ID', updated_at = now()
        WHERE capability = 'video' AND state IN ('submitting', 'blocked')
            AND NULLIF(btrim(provider_task_id), '') IS NULL
    """)
    op.drop_column("provider_attempts", "resolution_note")
    op.drop_column("provider_attempts", "resolved_by")
    op.drop_column("provider_attempts", "revision")
    op.drop_column("provider_lanes", "token")


def downgrade() -> None:
    raise NotImplementedError("003 is a forward-only data migration")
