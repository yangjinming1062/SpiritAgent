"""取消与已采用造型失配的人物壁纸。"""

from alembic import op

revision = "009"
down_revision = "008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        WITH configured AS (
            SELECT stage.user_id, item.id, version.snapshot_json->'source' AS source,
                CASE WHEN stage.current_static_json IS NOT NULL
                    THEN stage.current_static_json #>> '{outfit,content_hash}'
                    ELSE stage.composition_json #>> '{outfit_material,content_hash}'
                END AS outfit_hash,
                CASE WHEN stage.current_static_json IS NOT NULL
                    THEN stage.current_static_json->>'identity_hash'
                    ELSE stage.composition_json->>'identity_hash'
                END AS identity_hash
            FROM visual_presentations stage
            JOIN visual_items item ON item.user_id = stage.user_id AND item.id = stage.default_visual_id
            JOIN visual_versions version ON version.visual_id = item.id AND version.id = item.current_version_id
        )
        UPDATE visual_presentations stage
        SET default_visual_id = NULL
        FROM configured
        WHERE stage.user_id = configured.user_id AND stage.default_visual_id = configured.id
          AND configured.source->>'kind' = 'cinematic'
          AND (NULLIF(configured.identity_hash, '') <> configured.source->>'identity_hash'
               OR configured.outfit_hash <> configured.source #>> '{outfit,content_hash}')
        """)


def downgrade() -> None:
    # 已取消的偏好不重新设回。
    pass
