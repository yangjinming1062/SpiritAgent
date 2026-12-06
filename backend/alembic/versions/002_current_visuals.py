"""Migrate each work to one published result and preserve delivered episode media."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "002"
down_revision = "001"
branch_labels = None
depends_on = None


def _retain_shared_attachments() -> None:
    op.execute("""
        INSERT INTO life_episode_media (user_id, event_id, position, kind, source, state, alt, asset_id, poster_asset_id)
        SELECT e.user_id, e.id,
            (SELECT COALESCE(MAX(m.position) + 1, 0) FROM life_episode_media m
                WHERE m.user_id = e.user_id AND m.event_id = e.id),
            v.media_kind, 'original', 'succeeded',
            left(COALESCE(NULLIF(v.description, ''), NULLIF(v.title, ''), e.fact_json->>'title', ''), 180),
            media.id, poster.id
        FROM life_events e
        JOIN visual_versions v ON (v.user_id, v.visual_id, v.id) =
            (e.user_id, e.result_visual_id, e.result_visual_version_id)
        JOIN assets media ON media.user_id = e.user_id AND media.path = v.media_path
            AND media.state <> 'deleted' AND media.media_type LIKE v.media_kind || '/%'
        LEFT JOIN library_works work ON work.user_id = v.user_id AND work.id = v.library_work_id
        LEFT JOIN assets poster ON poster.user_id = e.user_id AND poster.path = v.poster_path
            AND poster.state <> 'deleted' AND poster.media_type LIKE 'image/%' AND v.media_kind = 'video'
            AND (split_part(poster.path, '/', 3) <> 'private-work' OR work.output_paths ? poster.path)
        WHERE e.shared_with_user AND e.trajectory_kind IS NOT NULL
            AND (v.library_work_id IS NULL OR work.released_at IS NOT NULL)
            AND (split_part(v.media_path, '/', 3) <> 'private-work' OR work.output_paths ? v.media_path)
            AND NOT EXISTS (
                SELECT 1 FROM life_episode_media m
                WHERE m.user_id = e.user_id AND m.event_id = e.id AND m.asset_id = media.id
            )
    """)


def _retain_sources() -> None:
    op.execute("""
        UPDATE visual_import_jobs j
        SET source_snapshot_json = COALESCE(
            (SELECT image.snapshot_json FROM visual_versions image
                WHERE image.user_id = j.owner_id AND image.visual_id = i.id
                    AND image.number = j.expected_version AND image.media_kind = 'image'),
            (SELECT image.snapshot_json FROM visual_versions image
                WHERE image.user_id = j.owner_id AND image.id = v.input_image_version_id),
            v.snapshot_json #- '{source,image_upgrade}'
        )
        FROM visual_items i JOIN visual_versions v ON v.id = i.current_version_id
        WHERE (i.user_id, i.id) = (j.owner_id, j.visual_id)
            AND v.snapshot_json->'source'->'image_upgrade' IS NOT NULL
            AND v.snapshot_json->'source'->'image_upgrade' <> 'null'::jsonb
    """)
    op.execute("""
        INSERT INTO job_assets (user_id, job_id, asset_id, role)
        SELECT j.user_id, j.id, a.id, 'dependency'
        FROM jobs j
        JOIN visual_jobs v ON v.id = j.id
        JOIN assets a ON a.user_id = j.user_id AND a.path = j.checkpoint->>'pose_path'
        WHERE j.state IN ('queued', 'running', 'paused', 'unknown') AND a.state <> 'deleted'
        ON CONFLICT ON CONSTRAINT uq_job_assets_role DO NOTHING
    """)
    op.execute("""
        INSERT INTO visual_version_assets (user_id, version_id, asset_id, role)
        SELECT v.user_id, v.id, a.id, 'input'
        FROM visual_items i
        JOIN visual_versions v ON v.id = i.current_version_id
        JOIN assets a ON a.user_id = v.user_id AND a.path = v.input_image_path AND a.state <> 'deleted'
        ON CONFLICT ON CONSTRAINT uq_visual_version_asset_role DO NOTHING
    """)


def _retire_old_results() -> None:
    op.execute("""
        CREATE TEMP TABLE retired_visuals ON COMMIT DROP AS
        SELECT v.id, v.visual_id, v.user_id, v.number
        FROM visual_versions v JOIN visual_items i ON (i.user_id, i.id) = (v.user_id, v.visual_id)
        WHERE i.current_version_id IS DISTINCT FROM v.id OR i.opening_only OR i.status = 'removed'
            OR v.removed_at IS NOT NULL
    """)
    op.execute("CREATE UNIQUE INDEX ON retired_visuals (id)")
    op.execute("CREATE INDEX ON retired_visuals (user_id, visual_id, number)")
    op.execute("""
        DELETE FROM ws_events e USING retired_visuals r
        WHERE e.user_id = r.user_id AND e.event_type = 'companion.visual.play'
            AND (e.payload->>'visual_id', e.payload->>'visual_version') = (r.visual_id::text, r.number::text)
    """)
    op.execute("""
        UPDATE ws_events SET payload = payload #- '{composition,media}'
        WHERE event_type = 'companion.visual.play' AND jsonb_typeof(payload#>'{composition,media}') = 'object'
    """)
    op.execute("""
        UPDATE visual_playbacks p
        SET status = CASE p.status WHEN 'started' THEN 'failed' WHEN 'queued' THEN 'expired'
            WHEN 'claimed' THEN 'expired' ELSE p.status END,
            error = CASE WHEN p.status IN ('queued', 'claimed', 'started') THEN '作品已更新' ELSE p.error END,
            snapshot_json = NULL
        FROM retired_visuals r WHERE (p.user_id, p.version_id) = (r.user_id, r.id)
    """)
    op.execute("""
        UPDATE visual_playbacks SET snapshot_json = snapshot_json - 'input_image_version_id'
        WHERE snapshot_json ? 'input_image_version_id'
    """)
    op.execute("""
        WITH presentation AS (
            SELECT p.user_id,
                EXISTS (SELECT 1 FROM retired_visuals r WHERE r.id = p.current_version_id) AS drop_current,
                EXISTS (SELECT 1 FROM retired_visuals r WHERE r.id = p.loop_version_id) AS drop_loop,
                EXISTS (SELECT 1 FROM retired_visuals r WHERE r.user_id = p.user_id AND
                    (r.visual_id::text, r.number::text) = (p.local_snapshot_json->>'id', p.local_snapshot_json->>'version'))
                    AS drop_local,
                EXISTS (SELECT 1 FROM retired_visuals r WHERE r.user_id = p.user_id AND
                    (r.visual_id::text, r.number::text) =
                    (p.pending_command_json->>'visual_id', p.pending_command_json->>'visual_version')) AS drop_pending,
                EXISTS (SELECT 1 FROM retired_visuals r WHERE r.user_id = p.user_id AND
                    (r.visual_id::text, r.number::text) IN (
                        (p.composition_json#>>'{actor,visual_id}', p.composition_json#>>'{actor,version}'),
                        (p.composition_json#>>'{cinematic,visual_id}', p.composition_json#>>'{cinematic,version}'),
                        (p.composition_json->>'scene_visual_id', p.composition_json->>'scene_version')
                    )) AS drop_composition
            FROM visual_presentations p
        )
        UPDATE visual_presentations p SET
            current_visual_id = CASE WHEN s.drop_current THEN NULL ELSE p.current_visual_id END,
            current_version_id = CASE WHEN s.drop_current THEN NULL ELSE p.current_version_id END,
            loop_visual_id = CASE WHEN s.drop_loop THEN NULL ELSE p.loop_visual_id END,
            loop_version_id = CASE WHEN s.drop_loop THEN NULL ELSE p.loop_version_id END,
            current_snapshot_json = CASE WHEN s.drop_current THEN NULL ELSE p.current_snapshot_json - 'input_image_version_id' END,
            loop_snapshot_json = CASE WHEN s.drop_loop THEN NULL ELSE p.loop_snapshot_json - 'input_image_version_id' END,
            local_snapshot_json = CASE WHEN s.drop_local THEN NULL ELSE p.local_snapshot_json - 'input_image_version_id' END,
            pending_command_json = CASE WHEN s.drop_pending THEN NULL ELSE p.pending_command_json #- '{composition,media}' END,
            composition_json = CASE WHEN s.drop_composition THEN NULL ELSE p.composition_json - 'media' END
        FROM presentation s WHERE s.user_id = p.user_id
    """)
    op.execute("""
        UPDATE visual_items i SET status = 'removed', current_version_id = NULL
        FROM retired_visuals r WHERE r.id = i.current_version_id
    """)
    op.execute("""
        UPDATE visual_presentations p SET default_visual_id = NULL
        FROM visual_items i WHERE i.id = p.default_visual_id AND i.status = 'removed'
    """)
    op.execute("""
        WITH retired_job_assets AS (
            DELETE FROM job_assets a USING visual_jobs v, jobs j
            WHERE a.job_id = v.id AND v.id = j.id AND a.user_id = j.user_id
                AND j.state = 'succeeded' AND a.role IN ('input', 'dependency')
            RETURNING a.user_id, a.asset_id
        ), import_review_assets AS (
            DELETE FROM job_assets a USING jobs j
            WHERE (a.user_id, a.job_id) = (j.user_id, j.id) AND j.kind = 'visual.import' AND a.role = 'review'
            RETURNING a.user_id, a.asset_id
        ), adopted_import_assets AS (
            DELETE FROM job_assets binding USING visual_import_jobs v, jobs j, assets a
            WHERE binding.job_id = v.id AND v.id = j.id AND binding.user_id = j.user_id
                AND (binding.user_id, binding.asset_id) = (a.user_id, a.id)
                AND j.state = 'succeeded' AND binding.role = 'retained'
                AND a.content_hash IS DISTINCT FROM v.original_hash
                AND (
                    a.path IN (
                        v.context_json#>>'{actor_asset,media_path}', v.context_json#>>'{actor_asset,poster_path}',
                        v.context_json#>>'{actor_asset,body,mask_path}',
                        v.context_json#>>'{actor_asset,body,first_frame_path}',
                        v.context_json#>>'{actor_asset,body,last_frame_path}'
                    ) OR EXISTS (
                        SELECT 1 FROM jsonb_array_elements(
                            COALESCE(NULLIF(v.context_json#>'{presentation_review,evidence,images}', 'null'::jsonb),
                                '[]'::jsonb)
                        ) frame WHERE frame->>'path' = a.path
                    )
                )
            RETURNING binding.user_id, binding.asset_id
        ), released AS (
            SELECT b.user_id, b.asset_id FROM visual_version_assets b JOIN retired_visuals r ON r.id = b.version_id
            UNION
            SELECT user_id, asset_id FROM retired_job_assets
            UNION
            SELECT user_id, asset_id FROM import_review_assets
            UNION
            SELECT user_id, asset_id FROM adopted_import_assets
        )
        UPDATE assets a SET state = 'cleanup', requested_at = now(), not_before = now()
        FROM released r WHERE (r.user_id, r.asset_id) = (a.user_id, a.id) AND a.state <> 'deleted'
    """)
    op.execute("""
        UPDATE visual_import_jobs v SET context_json = context_json - 'actor_asset' - 'presentation_review'
        FROM jobs j WHERE v.id = j.id AND j.state = 'succeeded'
            AND v.context_json ?| ARRAY['actor_asset', 'presentation_review']
    """)
    op.execute("DELETE FROM visual_versions v USING retired_visuals r WHERE r.id = v.id")


def upgrade() -> None:
    op.add_column("visual_import_jobs", sa.Column("source_snapshot_json", JSONB(none_as_null=True), nullable=True))
    op.add_column(
        "media_manual_operations",
        sa.Column("retain_audit_assets", sa.Boolean(), server_default=sa.true(), nullable=False),
    )
    op.execute("""
        UPDATE media_manual_operations m SET retain_audit_assets = false
        FROM jobs j WHERE (m.user_id, m.job_id) = (j.user_id, j.id) AND j.kind = 'visual.import'
    """)
    _retain_shared_attachments()
    _retain_sources()

    op.drop_constraint("fk_visual_job_result_pair", "visual_jobs", type_="foreignkey")
    op.drop_constraint("fk_visual_job_image_pair", "visual_jobs", type_="foreignkey")
    op.drop_constraint("fk_life_step_result_version", "life_steps", type_="foreignkey")
    op.drop_constraint("fk_life_event_result_version", "life_events", type_="foreignkey")
    for table in ("life_events", "life_steps"):
        op.drop_constraint(f"fk_{table}_result_visual_version_id_owner", table, type_="foreignkey")
    op.drop_constraint("fk_visual_version_input_pair", "visual_versions", type_="foreignkey")
    op.drop_constraint("fk_playback_version_pair", "visual_playbacks", type_="foreignkey")
    op.alter_column("visual_playbacks", "version_id", existing_type=sa.BigInteger(), nullable=True)
    op.create_foreign_key(
        "fk_playback_version_pair",
        "visual_playbacks",
        "visual_versions",
        ["visual_id", "version_id"],
        ["visual_id", "id"],
        ondelete="SET NULL (version_id)",
        deferrable=True,
        initially="DEFERRED",
    )

    _retire_old_results()
    op.execute("SET CONSTRAINTS ALL IMMEDIATE")
    op.drop_column("visual_items", "opening_only")
    op.drop_column("visual_versions", "input_image_id")
    op.drop_column("visual_versions", "input_image_version_id")
    op.drop_column("visual_versions", "removed_at")
    op.drop_column("visual_jobs", "result_image_id")
    op.drop_column("visual_jobs", "result_image_version_id")
    op.drop_column("visual_import_jobs", "expected_version")
    op.drop_constraint("uq_visual_versions_number", "visual_versions", type_="unique")
    op.create_unique_constraint(
        "uq_visual_versions_current_item", "visual_versions", ["visual_id"], deferrable=True, initially="DEFERRED"
    )


def downgrade() -> None:
    raise NotImplementedError("002 is a forward-only data migration")
