"""记录用户是否明确限定动作幅度。既有动作的幅度继续作为表演参考。"""

import sqlalchemy as sa
from alembic import op

revision = "011"
down_revision = "010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("action_definitions", sa.Column("motion_intensity_explicit", sa.Boolean()))
    op.alter_column("action_definitions", "motion_intensity_explicit", server_default=sa.false())


def downgrade() -> None:
    op.drop_column("action_definitions", "motion_intensity_explicit")
