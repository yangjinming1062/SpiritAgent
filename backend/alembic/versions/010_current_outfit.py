"""初始化账户穿着，清理已删除造型关联的影像版本。"""

import sqlalchemy as sa
from alembic import op

revision = "010"
down_revision = "009"
branch_labels = None
depends_on = None


def _initialize_current_outfits() -> None:
    op.add_column("visual_presentations", sa.Column("current_outfit_id", sa.BigInteger(), nullable=True))
    op.create_foreign_key(
        "fk_visual_presentations_current_outfit_id_owner",
        "visual_presentations",
        "companion_outfits",
        ["user_id", "current_outfit_id"],
        ["user_id", "id"],
        ondelete="SET NULL (current_outfit_id)",
    )
    op.execute("""
        WITH previous AS (
            SELECT user_id,
                COALESCE(NULLIF(current_static_json #> '{outfit}', 'null'::jsonb),
                         NULLIF(composition_json #> '{outfit_material}', 'null'::jsonb),
                         NULLIF(loop_snapshot_json #> '{snapshot_json,source,outfit}', 'null'::jsonb)) AS outfit
            FROM visual_presentations
        ),
        choices AS (
            SELECT DISTINCT ON (outfit.user_id) outfit.user_id, outfit.id
            FROM companion_outfits outfit
            LEFT JOIN previous ON previous.user_id = outfit.user_id
            LEFT JOIN library_works work ON work.id = outfit.library_work_id
            WHERE outfit.status = 'ready' AND outfit.fullbody_url <> ''
              AND (outfit.library_work_id IS NULL OR work.released_at IS NOT NULL)
            ORDER BY outfit.user_id,
                (outfit.id::text = previous.outfit->>'material_id'
                 AND outfit.fullbody_url = previous.outfit->>'path') DESC NULLS LAST,
                outfit.is_initial DESC, outfit.id
        )
        INSERT INTO visual_presentations (user_id, current_outfit_id)
        SELECT user_id, id FROM choices
        ON CONFLICT (user_id) DO UPDATE SET current_outfit_id = EXCLUDED.current_outfit_id
        """)
    op.execute("""
        UPDATE visual_presentations stage
        SET pending_command_json = NULL, state_revision = stage.state_revision + 1
        FROM visual_playbacks play
        WHERE play.user_id = stage.user_id AND play.selection = 'outfit'
          AND play.play_id = stage.pending_command_json->>'play_id'
        """)
    op.execute("""
        UPDATE visual_playbacks SET status = 'expired', error = '换装流程已更新', updated_at = now()
        WHERE selection = 'outfit' AND status IN ('queued', 'claimed')
        """)
    op.execute("UPDATE visual_presentations SET outfit_decision_json = NULL WHERE outfit_decision_json IS NOT NULL")
    op.execute("""
        UPDATE job_requests r SET request_id = r.request_id || ':' || j.outfit_id::text
        FROM visual_jobs j WHERE j.id = r.job_id AND j.outfit_id IS NOT NULL
          AND ((j.request_source = 'base_preparation' AND r.request_id ~ '^base-motion:[0-9a-f]{64}$')
            OR (j.request_source = 'stage_preparation' AND
                r.request_id ~ '^stage-(idle:[0-9a-f]{64}|variant:[0-9a-f]{64}:[0-9]+)$'))
        """)
    op.execute("""
        UPDATE media_continuations w SET
            context_json = (w.context_json - 'target') || jsonb_build_object(
                'outfit_id', j.outfit_id::text, 'outfit_hash', w.context_json #>> '{target,1}'),
            operation_id = CASE WHEN j.outfit_id IS NOT NULL AND w.operation_id LIKE 'base-motion:%'
                    AND split_part(w.operation_id, ':', 3) = 'continue'
                THEN concat_ws(':', 'base-motion', split_part(w.operation_id, ':', 2), j.outfit_id, 'continue')
                ELSE w.operation_id END
        FROM visual_jobs j WHERE j.id = w.owner_job_id AND w.owner_kind = 'visuals.preparation'
        """)
    op.execute("""
        UPDATE visual_stage_preparations
        SET decision_json = jsonb_set(decision_json, '{coverage,request_id}', to_jsonb(
            (decision_json #>> '{coverage,request_id}') || ':' ||
            (decision_json #>> '{coverage,snapshot,source,outfit,material_id}')))
        WHERE decision_json #>> '{coverage,request_id}' ~ '^stage-idle:[0-9a-f]{64}$'
          AND decision_json #>> '{coverage,snapshot,source,outfit,material_id}' IS NOT NULL
        """)


def _remove_orphaned_visual_versions() -> None:
    op.add_column("visual_items", sa.Column("last_version_number", sa.Integer(), nullable=False, server_default="1"))
    op.execute("""
        UPDATE visual_items AS item SET last_version_number = latest.number
        FROM (SELECT visual_id, max(number) AS number FROM visual_versions GROUP BY visual_id) AS latest
        WHERE item.id = latest.visual_id AND latest.number > 1
        """)
    op.add_column("visual_versions", sa.Column("removed_at", sa.DateTime(timezone=True)))
    op.add_column(
        "visual_items", sa.Column("image_deduplicated", sa.Boolean(), nullable=False, server_default=sa.true())
    )
    op.drop_index("uq_visual_items_image_content", table_name="visual_items")
    op.create_index(
        "uq_visual_items_image_content",
        "visual_items",
        ["user_id", "content_hash", "library_work_id"],
        unique=True,
        postgresql_where=sa.text("media_kind = 'image' AND status <> 'removed' AND image_deduplicated"),
        postgresql_nulls_not_distinct=True,
    )
    op.execute("""
        UPDATE visual_versions AS version
        SET removed_at = now()
        WHERE version.snapshot_json #>> '{source,outfit,material_id}' ~ '^[1-9][0-9]*$'
          AND version.snapshot_json #>> '{source,kind}' IN ('actor', 'cinematic', 'analysis')
          AND (version.snapshot_json #>> '{source,kind}' <> 'analysis'
               OR (version.snapshot_json #>> '{source,analysis_pending}' = 'false'
                   AND version.snapshot_json #>> '{source,asset_kind}' IN ('actor', 'cinematic')))
          AND NOT EXISTS (
              SELECT 1 FROM companion_outfits AS outfit
              WHERE outfit.user_id = version.user_id
                AND outfit.id::text = version.snapshot_json #>> '{source,outfit,material_id}'
          )
        """)
    op.execute("""
        UPDATE visual_presentations AS stage
        SET default_visual_id = NULL, state_revision = stage.state_revision + 1
        FROM visual_items AS item, visual_versions AS version
        WHERE stage.user_id = item.user_id AND stage.default_visual_id = item.id
          AND version.id = item.current_version_id
          AND (version.removed_at IS NOT NULL OR (version.snapshot_json #>> '{source,kind}' = 'cinematic'
               AND version.snapshot_json #>> '{source,outfit,material_id}' IS DISTINCT FROM stage.current_outfit_id::text))
        """)
    op.execute("""
        WITH lost AS (
            SELECT item.id, item.user_id, item.library_work_id, fallback.*
            FROM visual_items AS item
            JOIN visual_versions AS current ON current.id = item.current_version_id AND current.removed_at IS NOT NULL
            LEFT JOIN LATERAL (
                SELECT version.id AS version_id, version.media_kind, version.description, version.content_hash,
                       version.outfit_id, version.scene_id, version.action_id, version.snapshot_json->'source' AS source
                FROM visual_versions AS version
                WHERE version.visual_id = item.id AND version.removed_at IS NULL
                ORDER BY version.number DESC LIMIT 1
            ) AS fallback ON true
        )
        UPDATE visual_items AS item
        SET current_version_id = lost.version_id,
            status = CASE WHEN lost.version_id IS NULL THEN 'removed' ELSE 'ready' END,
            media_kind = COALESCE(lost.media_kind, item.media_kind),
            description = COALESCE(lost.description, item.description),
            content_hash = COALESCE(lost.content_hash, item.content_hash),
            image_deduplicated = lost.media_kind IS DISTINCT FROM 'image' OR (
                NOT EXISTS (SELECT 1 FROM visual_items other WHERE other.id <> item.id
                    AND other.user_id = item.user_id AND other.media_kind = 'image' AND other.status <> 'removed'
                    AND other.library_work_id IS NOT DISTINCT FROM item.library_work_id
                    AND other.content_hash = lost.content_hash)
                AND NOT EXISTS (SELECT 1 FROM lost earlier WHERE earlier.id < item.id
                    AND earlier.user_id = item.user_id AND earlier.media_kind = 'image'
                    AND earlier.library_work_id IS NOT DISTINCT FROM item.library_work_id
                    AND earlier.content_hash = lost.content_hash)),
            asset_kind = COALESCE(NULLIF(lost.source->>'kind', 'analysis'), lost.source->>'asset_kind', item.asset_kind),
            clip_kind = CASE WHEN lost.media_kind = 'video' THEN
                COALESCE(lost.source->>'clip_kind', lost.source #>> '{action,clip_kind}') END,
            allowed_triggers = CASE
                WHEN lost.source->>'kind' = 'analysis' AND lost.media_kind = 'image'
                    AND lost.source->>'presentation_approved' = 'true' THEN '["manual", "periodic"]'::jsonb
                WHEN lost.source->>'presentation_approved' = 'true'
                    THEN COALESCE(lost.source #> '{action,allowed_triggers}', '[]'::jsonb)
                ELSE '[]'::jsonb END,
            outfit_id = lost.outfit_id, scene_id = lost.scene_id, action_id = lost.action_id
        FROM lost
        WHERE item.id = lost.id AND item.user_id = lost.user_id
        """)
    op.execute("""
        UPDATE visual_playbacks AS play
        SET status = 'failed', error = '关联造型已删除', updated_at = now()
        WHERE play.status IN ('queued', 'claimed', 'started')
          AND EXISTS (SELECT 1 FROM visual_versions v WHERE v.id = play.version_id AND v.removed_at IS NOT NULL)
        """)
    op.execute("""
        WITH flags AS (
            SELECT p.user_id,
                   EXISTS (SELECT 1 FROM visual_versions v
                           WHERE v.id = p.current_version_id AND v.removed_at IS NOT NULL) AS current_lost,
                   EXISTS (SELECT 1 FROM visual_versions v
                           WHERE v.id = p.loop_version_id AND v.removed_at IS NOT NULL) AS loop_lost,
                   EXISTS (SELECT 1 FROM visual_versions v WHERE v.user_id = p.user_id AND v.removed_at IS NOT NULL
                           AND v.visual_id::text = p.local_snapshot_json->>'id'
                           AND v.number::text = p.local_snapshot_json->>'version') AS local_lost,
                   EXISTS (SELECT 1 FROM visual_versions v WHERE v.user_id = p.user_id AND v.removed_at IS NOT NULL
                           AND ((v.visual_id::text = p.composition_json #>> '{actor,visual_id}'
                                 AND v.number::text = p.composition_json #>> '{actor,version}')
                                OR (v.visual_id::text = p.composition_json #>> '{cinematic,visual_id}'
                                    AND v.number::text = p.composition_json #>> '{cinematic,version}'))) AS base_lost,
                   p.composition_json #>> '{outfit_material,material_id}' IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM companion_outfits o WHERE o.user_id = p.user_id
                         AND o.id::text = p.composition_json #>> '{outfit_material,material_id}') AS base_outfit_lost,
                   EXISTS (SELECT 1 FROM visual_versions v WHERE v.user_id = p.user_id AND v.removed_at IS NOT NULL
                           AND v.visual_id::text = p.pending_command_json->>'visual_id'
                           AND v.number::text = p.pending_command_json->>'visual_version') AS pending_lost,
                   p.current_static_json #>> '{outfit,material_id}' IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM companion_outfits o WHERE o.user_id = p.user_id
                         AND o.id::text = p.current_static_json #>> '{outfit,material_id}') AS static_lost,
                   p.pending_static_json #>> '{outfit,material_id}' IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM companion_outfits o WHERE o.user_id = p.user_id
                         AND o.id::text = p.pending_static_json #>> '{outfit,material_id}') AS pending_static_lost
            FROM visual_presentations p
        )
        UPDATE visual_presentations p
        SET current_visual_id = CASE WHEN current_lost THEN NULL ELSE p.current_visual_id END,
            current_version_id = CASE WHEN current_lost THEN NULL ELSE p.current_version_id END,
            current_snapshot_json = CASE WHEN current_lost THEN NULL ELSE p.current_snapshot_json END,
            loop_visual_id = CASE WHEN loop_lost THEN NULL ELSE p.loop_visual_id END,
            loop_version_id = CASE WHEN loop_lost THEN NULL ELSE p.loop_version_id END,
            loop_snapshot_json = CASE WHEN loop_lost THEN NULL ELSE p.loop_snapshot_json END,
            local_snapshot_json = CASE WHEN local_lost THEN NULL ELSE p.local_snapshot_json END,
            composition_json = CASE WHEN base_lost OR base_outfit_lost OR (static_lost AND p.composition_json IS NULL)
                THEN jsonb_strip_nulls(jsonb_build_object(
                    'mode', 'layered', 'selection_source', 'base',
                    'layout', CASE WHEN p.composition_json->>'mode' = 'layered' THEN p.composition_json->'layout' ELSE '{}'::jsonb END,
                    'outfit_material', CASE WHEN NOT base_outfit_lost THEN p.composition_json->'outfit_material' END,
                    'identity_path', COALESCE(p.composition_json->>'identity_path', p.current_static_json->>'identity_path'),
                    'identity_hash', COALESCE(p.composition_json->>'identity_hash', p.current_static_json->>'identity_hash'),
                    'scene_material', COALESCE(NULLIF(p.composition_json->'scene_material','null'),p.current_static_json->'scene'),
                    'scene_visual_id',p.composition_json->'scene_visual_id', 'scene_version',p.composition_json->'scene_version'))
                ELSE p.composition_json END,
            current_static_json = CASE WHEN static_lost THEN NULL ELSE p.current_static_json END,
            pending_static_json = CASE WHEN pending_static_lost THEN NULL ELSE p.pending_static_json END,
            pending_command_json = CASE WHEN pending_lost THEN NULL ELSE p.pending_command_json END,
            state_revision = p.state_revision + 1
        FROM flags
        WHERE p.user_id = flags.user_id AND (current_lost OR loop_lost OR local_lost OR base_lost OR base_outfit_lost
            OR pending_lost OR static_lost OR pending_static_lost)
        """)
    op.execute("""
        WITH affected AS (
            SELECT detail.id
            FROM visual_jobs AS detail
            JOIN jobs AS job ON job.id = detail.id
            WHERE job.state IN ('queued', 'running', 'paused', 'unknown')
            AND (EXISTS (
                SELECT 1 FROM visual_versions v
                WHERE v.user_id = job.user_id AND v.removed_at IS NOT NULL
                  AND ((v.visual_id = detail.target_visual_id AND v.number = detail.expected_version)
                       OR v.id IN (detail.result_version_id, detail.result_image_version_id))
            ) OR (
                detail.snapshot_json #>> '{source,outfit,material_id}' ~ '^[1-9][0-9]*$'
                AND NOT EXISTS (
                    SELECT 1 FROM companion_outfits o WHERE o.user_id = job.user_id
                      AND o.id::text = detail.snapshot_json #>> '{source,outfit,material_id}'
                )
            ))
        ), cancelled AS (
            UPDATE jobs AS job SET state = 'cancelled', stage = 'cancelled', error = '关联造型已删除',
            cancel_requested = true, not_before = NULL, finished_at = now(), updated_at = now(), revision = revision + 1
            FROM affected WHERE job.id = affected.id RETURNING job.id, job.user_id
        )
        UPDATE life_steps AS step
        SET state = 'cancelled', disposition = 'cancelled', wait_reason = '关联造型已删除',
            not_before = NULL, error = '关联造型已删除', finished_at = now(), updated_at = now()
        FROM cancelled
        WHERE step.job_id = cancelled.id AND step.user_id = cancelled.user_id
          AND step.kind = 'visual.generate' AND step.state IN ('planned','running','unknown')
        """)
    op.execute("""
        UPDATE provider_attempts AS attempt
        SET cancel_requested = true, request_json = NULL,
            state = CASE WHEN attempt.state IN ('queued','rate_limited','paused','claimed')
                         THEN 'cancelled' ELSE attempt.state END,
            updated_at = now(), revision = attempt.revision + 1
        FROM jobs AS job
        WHERE job.id = attempt.job_id AND job.state = 'cancelled' AND job.error = '关联造型已删除'
          AND attempt.owner_kind = 'visuals' AND NOT attempt.cancel_requested
          AND attempt.state NOT IN ('succeeded','failed','cancelled','stopped')
        """)
    for item_field, version_field in (
        ("result_visual_id", "result_version_id"),
        ("result_image_id", "result_image_version_id"),
    ):
        op.execute(f"""
            UPDATE visual_jobs AS job SET {item_field} = NULL, {version_field} = NULL
            FROM visual_versions AS version
            WHERE version.id = job.{version_field} AND version.removed_at IS NOT NULL
            """)
    op.execute("""
        WITH affected AS (
            SELECT analysis.id, original.number AS restore_number, original.path AS original_path
            FROM visual_import_jobs AS analysis
            JOIN visual_versions AS version ON version.visual_id = analysis.visual_id
                AND version.number = analysis.expected_version AND version.removed_at IS NOT NULL
            JOIN visual_items AS item ON item.id = analysis.visual_id
            LEFT JOIN visual_versions AS current ON current.id = item.current_version_id
            LEFT JOIN LATERAL (
                SELECT v.number, v.snapshot_json #>> '{source,original_path}' AS path
                FROM visual_versions v WHERE v.visual_id = item.id AND v.removed_at IS NULL
                  AND v.snapshot_json #>> '{source,original_path}' IS NOT NULL
                  AND (v.id = current.id AND current.snapshot_json #>> '{source,image_upgrade,version_id}' IS NULL
                       OR v.media_kind = 'image' AND current.snapshot_json #>> '{source,image_upgrade,version_id}' IS NOT NULL)
                ORDER BY v.number DESC LIMIT 1
            ) original ON true
        ), reset AS (
            UPDATE visual_import_jobs AS analysis
            SET expected_version = affected.restore_number, result_json = NULL, selections_json = '[]',
                context_json = jsonb_strip_nulls(jsonb_build_object('user_notes', analysis.context_json->'user_notes',
                    'correction_notes', analysis.context_json->'correction_notes'))
            FROM affected WHERE analysis.id = affected.id AND affected.original_path IS NOT NULL
            RETURNING analysis.id
        ), released AS (
            DELETE FROM job_assets AS binding USING affected, assets AS asset
            WHERE binding.job_id = affected.id AND binding.asset_id = asset.id
              AND asset.path IS DISTINCT FROM affected.original_path
            RETURNING binding.asset_id
        ), reset_jobs AS (
            UPDATE jobs AS job
            SET state = 'cancelled', stage = 'cancelled', error = '关联造型已删除',
                cancel_requested = true, not_before = NULL, finished_at = now(), updated_at = now(), revision = revision + 1
            WHERE job.id IN (SELECT id FROM reset)
            RETURNING job.id
        )
        UPDATE assets AS asset
        SET state = 'cleanup', requested_at = now(), not_before = LEAST(asset.not_before, now())
        WHERE asset.id IN (SELECT asset_id FROM released)
        """)
    op.execute("""
        DELETE FROM jobs AS job
        USING visual_import_jobs AS analysis, visual_versions AS version
        WHERE job.id = analysis.id AND version.visual_id = analysis.visual_id
          AND version.number = analysis.expected_version AND version.removed_at IS NOT NULL
        """)
    op.execute("""
        WITH released AS (
            DELETE FROM visual_version_assets AS binding USING visual_versions AS version
            WHERE binding.version_id = version.id AND version.removed_at IS NOT NULL
              AND (binding.role NOT IN ('media', 'poster', 'mask', 'first_frame', 'last_frame')
                   OR (NOT EXISTS (SELECT 1 FROM life_events e WHERE e.result_visual_version_id = version.id)
                       AND NOT EXISTS (SELECT 1 FROM life_steps s WHERE s.result_visual_version_id = version.id)))
            RETURNING binding.asset_id
        )
        UPDATE assets SET state = 'cleanup', requested_at = now(), not_before = LEAST(not_before, now())
        WHERE id IN (SELECT asset_id FROM released)
        """)


def _repair_unpublished_imports() -> None:
    op.execute("""
        CREATE TEMP TABLE missing_import_outfits_010 ON COMMIT DROP AS
        SELECT a.id, array_agg(DISTINCT link.outfit) AS outfits,
               array_remove(array_agg(DISTINCT link.key), NULL) AS keys
        FROM visual_import_jobs a CROSS JOIN LATERAL (
            SELECT a.context_json #>> '{pending_application,snapshot,source,outfit,material_id}' AS outfit, NULL::text AS key
            UNION ALL
            SELECT m->>'material_id', NULL FROM jsonb_array_elements(a.context_json->'selected_materials') m
            WHERE m->>'kind' = 'outfit'
            UNION ALL
            SELECT ref.id, c #>> '{observation,key}' FROM jsonb_array_elements(a.result_json->'components') c
            CROSS JOIN LATERAL (
                SELECT c->>'material_id' AS id UNION ALL
                SELECT op->>'material_id' FROM jsonb_array_elements(a.selections_json) op
                WHERE op->>'key' = c #>> '{observation,key}'
            ) ref WHERE c #>> '{observation,kind}' = 'outfit'
        ) link
        WHERE link.outfit IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM companion_outfits o WHERE o.user_id = a.owner_id AND o.id::text = link.outfit
        ) GROUP BY a.id
        """)
    op.execute("""
        UPDATE visual_import_jobs a SET
            context_json = CASE WHEN a.result_json IS NULL THEN jsonb_strip_nulls(jsonb_build_object(
                    'user_notes', a.context_json->'user_notes', 'correction_notes', a.context_json->'correction_notes'))
                ELSE (a.context_json - ARRAY['pending_application','presentation_review','execution_key'])
                || jsonb_build_object(
                    'selected_materials', ARRAY(SELECT m FROM jsonb_array_elements(a.context_json->'selected_materials') m
                        WHERE NOT (m->>'kind' = 'outfit' AND m->>'material_id' = ANY(lost.outfits))),
                    'created_materials', ARRAY(SELECT CASE WHEN m->>'kind' = 'outfit' AND m->>'material_id' = ANY(lost.outfits)
                        THEN m || '{"state":"released"}'::jsonb ELSE m END
                        FROM jsonb_array_elements(a.context_json->'created_materials') m)) END,
            result_json = (a.result_json - ARRAY['presentation_verdict','blocking_reasons']) || jsonb_build_object(
                'components', ARRAY(SELECT CASE WHEN c #>> '{observation,key}' = ANY(lost.keys)
                    THEN (CASE WHEN c->>'material_id' IS NULL OR c->>'material_id' = ANY(lost.outfits)
                            THEN (c - ARRAY['material_id','failure_code','failure_summary','extraction_key'])
                               || jsonb_build_object('status','ambiguous','created',false,'reason','关联造型已删除')
                            ELSE c END)
                        || jsonb_build_object('revision',coalesce((c->>'revision')::int,0)+1,
                            'matches',ARRAY(SELECT m FROM jsonb_array_elements(c->'matches') m
                                WHERE m->>'material_id' <> ALL(lost.outfits)))
                    ELSE c END FROM jsonb_array_elements(a.result_json->'components') c)),
            selections_json = to_jsonb(ARRAY(SELECT CASE WHEN op->>'state' = 'running'
                THEN op || '{"state":"queued"}'::jsonb ELSE op END FROM jsonb_array_elements(a.selections_json) op
                WHERE a.result_json IS NOT NULL AND (op->>'key' <> ALL(lost.keys)
                    OR (op->>'material_id' IS NOT NULL AND op->>'material_id' <> ALL(lost.outfits)))))
        FROM missing_import_outfits_010 lost WHERE a.id = lost.id
        """)
    op.execute("""
        UPDATE jobs j SET state = CASE WHEN a.result_json IS NULL THEN 'cancelled' ELSE 'paused' END,
            stage = CASE WHEN a.result_json IS NULL THEN 'cancelled'
                WHEN jsonb_array_length(a.selections_json) > 0 OR NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(a.result_json->'components') c
                    WHERE c->>'status' NOT IN ('created','reused','skipped','undone')
                ) THEN 'organize' ELSE 'confirmation' END,
            error = '关联造型已删除', cancel_requested = a.result_json IS NULL, not_before = NULL,
            finished_at = CASE WHEN a.result_json IS NULL THEN now() END, revision = revision + 1, updated_at = now()
        FROM visual_import_jobs a JOIN missing_import_outfits_010 lost ON lost.id = a.id WHERE j.id = a.id
        """)
    op.execute("""
        WITH retained AS (
            SELECT a.id, v.snapshot_json #>> '{source,original_path}' AS original,
                jsonb_path_query_array(jsonb_build_array(a.context_json, a.result_json), 'strict $.** ? (@.type() == "string")') AS values
            FROM missing_import_outfits_010 lost JOIN visual_import_jobs a ON a.id = lost.id
            JOIN visual_versions v ON v.visual_id = a.visual_id AND v.number = a.expected_version
        ), released AS (
            DELETE FROM job_assets b USING retained, assets asset
            WHERE b.job_id = retained.id AND b.role = 'retained' AND b.asset_id = asset.id
              AND asset.path IS DISTINCT FROM retained.original AND NOT (retained.values ? asset.path)
            RETURNING b.asset_id
        )
        UPDATE assets SET state = 'cleanup', requested_at = now(), not_before = LEAST(not_before, now())
        WHERE id IN (SELECT asset_id FROM released)
        """)


def upgrade() -> None:
    _initialize_current_outfits()
    _remove_orphaned_visual_versions()
    _repair_unpublished_imports()


def downgrade() -> None:
    raise NotImplementedError("修订 010 仅支持升级")
