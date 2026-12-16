"""为整景日常保留原穿着和用户选择时间。"""

import sqlalchemy as sa
from alembic import op

revision = "006"
down_revision = "005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "visual_presentations",
        sa.Column("routine_return_outfit_id", sa.BigInteger()),
    )
    op.create_foreign_key(
        "fk_visual_presentations_routine_return_outfit_id_owner",
        "visual_presentations",
        "companion_outfits",
        ["user_id", "routine_return_outfit_id"],
        ["user_id", "id"],
        ondelete="SET NULL (routine_return_outfit_id)",
    )
    op.add_column("visual_presentations", sa.Column("manual_selection_at", sa.DateTime(timezone=True)))
    # 旧复用清单没有播放时机，不能把其中的作品直接当作正在发生的生活。
    op.execute(
        """UPDATE visual_stage_preparations
           SET decision_json = (decision_json - 'reuse_visual_ids') || '{"moments": [], "planned": false}'::jsonb,
               due_at = now()"""
    )


def downgrade() -> None:
    raise NotImplementedError("006 is a forward-only data migration")
