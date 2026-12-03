"""移除影像呈现、素材添置和图片生成工具集的偏好。"""

import sqlalchemy as sa
from alembic import op

revision = "004"
down_revision = "003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        UPDATE user_settings SET setting_value = setting_value - 'image_generation'
        WHERE setting_key = 'toolsets.disabled' AND jsonb_typeof(setting_value) = 'array'
          AND setting_value ? 'image_generation'
        """)
    op.execute("""
        UPDATE visual_stage_preparations AS preparation
        SET due_at = CURRENT_TIMESTAMP
        FROM visual_presentations AS presentation
        WHERE preparation.user_id = presentation.user_id AND NOT presentation.autonomous_enabled
        """)
    # 系统暂停的备片交回账户的串行调度，保留原工作项和供应商检查点。
    op.execute("""
        UPDATE jobs AS job SET stage = 'resume_waiting', checkpoint = job.checkpoint - 'failure_reason'
        FROM visual_presentations AS presentation
        WHERE job.user_id = presentation.user_id AND NOT presentation.autonomous_enabled
          AND job.kind = 'visual.generate' AND job.state = 'paused' AND job.stage = 'paused'
          AND NOT job.cancel_requested AND NOT job.cleanup_pending
          AND job.checkpoint @> '{"source": "stage_preparation", "failure_reason": "temporary",
                                  "paused_by_user": false, "submission_unknown": false}'
          AND NOT (job.checkpoint @> '{"continued_by_user": true}')
        """)
    op.execute("""
        UPDATE jobs SET checkpoint = checkpoint - 'continued_by_user'
        WHERE kind = 'visual.generate'
          AND jsonb_typeof(checkpoint) = 'object'
          AND checkpoint ? 'continued_by_user'
        """)
    # 旧版把读取身份参考图失败也记为候选检查失败，零次提交的任务可以重试制作。
    op.execute("""
        UPDATE jobs AS job SET stage = 'prepare', error = '尚未生成环境图片，请核对形象后重试制作'
        FROM scene_jobs AS scene
        WHERE scene.id = job.id AND scene.attempt_count = 0
          AND job.state = 'failed' AND job.stage = 'review_failed'
          AND COALESCE(job.checkpoint #> '{image_chain,candidates}', '[]'::jsonb) = '[]'::jsonb
          AND COALESCE(job.checkpoint #> '{image_chain,pending_urls}', '[]'::jsonb) = '[]'::jsonb
          AND job.checkpoint #>> '{image_chain,phase}' IS DISTINCT FROM 'submitting'
          AND job.checkpoint #>> '{image_chain,stop_reason}' IS DISTINCT FROM 'result_unknown'
        """)
    op.drop_column("visual_presentations", "autonomous_enabled")
    op.drop_column("personas", "outfit_policy")
    op.drop_column("personas", "scene_policy")


def downgrade() -> None:
    for column in ("scene_policy", "outfit_policy"):
        op.add_column(
            "personas", sa.Column(column, sa.String(length=16), server_default="llm_may_replace", nullable=False)
        )
    op.add_column(
        "visual_presentations",
        sa.Column("autonomous_enabled", sa.Boolean(), server_default=sa.true(), nullable=False),
    )
