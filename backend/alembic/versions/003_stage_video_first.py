"""区分视频起始图和独立作品，保存情境换装决定。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "003"
down_revision = "002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("visual_items", sa.Column("opening_only", sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column("visual_presentations", sa.Column("outfit_decision_json", postgresql.JSONB(none_as_null=True)))
    op.execute("""
        UPDATE life_steps SET action_json = action_json || '{"media_kind":"image"}'::jsonb
        WHERE kind = 'visual.generate' AND action_json->>'capability' = 'visual.generate'
          AND NOT (action_json ? 'media_kind')
        """)
    op.execute("""
        UPDATE visual_items AS image
        SET opening_only = true
        FROM visual_versions AS version
        WHERE image.media_kind = 'image' AND version.user_id = image.user_id
          AND version.id = image.current_version_id AND version.visual_id = image.id AND version.number = 1
          AND version.snapshot_json #>> '{source,original_path}' IS NULL
          AND EXISTS (
              SELECT 1 FROM visual_jobs AS video
              WHERE video.owner_id = image.user_id AND video.target_kind = 'video'
                AND video.result_image_id = image.id AND video.result_image_version_id = version.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM visual_jobs AS photo
              WHERE photo.owner_id = image.user_id AND photo.target_kind = 'image'
                AND photo.result_visual_id = image.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM visual_import_jobs AS uploaded
              WHERE uploaded.owner_id = image.user_id AND uploaded.visual_id = image.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM visual_presentations AS stage
              WHERE stage.user_id = image.user_id AND stage.default_visual_id = image.id
          )
        """)


def downgrade() -> None:
    op.drop_column("visual_presentations", "outfit_decision_json")
    op.drop_column("visual_items", "opening_only")
