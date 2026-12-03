"""为历史影像版本保存各自的媒体类型。"""

import sqlalchemy as sa
from alembic import op

revision = "005"
down_revision = "004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("visual_versions", sa.Column("media_kind", sa.String(8)))
    op.execute("""
        UPDATE visual_versions AS version
        SET media_kind = item.media_kind
        FROM visual_items AS item
        WHERE item.id = version.visual_id
        """)
    op.alter_column("visual_versions", "media_kind", nullable=False)
    op.create_check_constraint("ck_visual_versions_media_kind", "visual_versions", "media_kind IN ('image', 'video')")


def downgrade() -> None:
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (
                SELECT 1 FROM visual_versions AS version
                JOIN visual_items AS item ON item.id = version.visual_id
                WHERE version.media_kind <> item.media_kind
            ) THEN
                RAISE EXCEPTION '已存在图片升级的视频版本，无法降级到不识别各版本媒体类型的结构';
            END IF;
        END $$;
        """)
    op.drop_constraint("ck_visual_versions_media_kind", "visual_versions", type_="check")
    op.drop_column("visual_versions", "media_kind")
