"""保存影像制作来源，接回有冻结输入的制作并继承已使用的修正预算。"""

import sqlalchemy as sa
from alembic import op

revision = "008"
down_revision = "007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("visual_jobs", sa.Column("request_source", sa.String(24)))
    op.execute("""
        UPDATE visual_jobs AS visual
        SET request_source = CASE
            WHEN job.checkpoint->>'source' IN ('user_requested', 'autonomous', 'base_preparation', 'stage_preparation')
                THEN job.checkpoint->>'source'
            WHEN visual.purpose IN ('regenerate', 'upgrade') OR EXISTS (
                SELECT 1 FROM job_requests AS request WHERE request.job_id = job.id
                  AND request.user_id = job.user_id AND request.request_id LIKE 'manual:visual:%'
            ) THEN 'user_requested'
        END
        FROM jobs AS job WHERE job.id = visual.id
        """)
    # 内嵌检查点是 JSON 字符串。只解析供迁移判定的副本，原提示词和候选逐字保留。
    op.execute(r"""
        CREATE FUNCTION pg_temp.visual_chain(document text) RETURNS jsonb
        LANGUAGE sql IMMUTABLE STRICT AS $$
            SELECT CASE WHEN pg_input_is_valid(body, 'jsonb') THEN body::jsonb END
            FROM (SELECT regexp_replace(document, '(?<!\\)((?:\\\\)*)\\u0000', '\1 ', 'g') AS body) sanitized
        $$
        """)
    op.execute("""
        WITH chains AS MATERIALIZED (
            SELECT job.id, key AS field, pg_temp.visual_chain(job.checkpoint->>key) AS chain,
                (job.checkpoint->'candidate'->>'media_kind' = 'video' OR
                 NULLIF(job.checkpoint->>'source_path', '') IS NOT NULL) AS has_current_video
            FROM jobs AS job
            CROSS JOIN unnest(ARRAY['video_chain_json', 'image_chain_json', 'reference_alignment_chain_json']) AS key
            WHERE job.kind = 'visual.generate' AND job.state IN ('queued', 'running', 'failed', 'paused', 'unknown')
              AND jsonb_typeof(job.checkpoint->key) = 'string'
        ), candidates AS MATERIALIZED (
            SELECT id, field, candidate->'attempt' AS attempt, candidate->'review' AS review
            FROM chains, LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(chain->'candidates') = 'array'
                THEN chain->'candidates' ELSE '[]'::jsonb END) AS candidate
        ), attempts AS (
            SELECT id, field, attempt FROM candidates
            UNION
            SELECT id, field, chain->'active_index' FROM chains
            WHERE field <> 'video_chain_json' OR chain->>'phase' IN ('submitting', 'processing', 'storing', 'evaluating')
               OR has_current_video OR chain->>'result_url' IS NOT NULL OR chain->>'queue_request_id' IS NOT NULL
            UNION
            SELECT c.id, c.field, to_jsonb(p.attempt_index) FROM chains c
            JOIN provider_attempts p ON p.job_id = c.id AND p.generation_id = c.chain->>'generation_id'
            WHERE c.field = 'video_chain_json' AND p.owner_kind = 'visuals' AND p.attempt_index >= 0
        ), rejected AS (
            SELECT c.id, c.field, min((c.attempt #>> '{}')::numeric) AS first_attempt
            FROM candidates c
            WHERE jsonb_typeof(c.attempt) = 'number' AND c.review->>'status' = 'complete' AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.review->'required') = 'array'
                    THEN c.review->'required' ELSE '[]'::jsonb END) AS dimension
                WHERE c.review->dimension->>'verdict' IN ('fail', 'review')
            )
            GROUP BY c.id, c.field
        ), spent AS (
            SELECT a.id, count(*) AS rounds FROM attempts a
            JOIN chains c USING (id, field) LEFT JOIN rejected r USING (id, field)
            WHERE jsonb_typeof(a.attempt) = 'number' AND (
                a.attempt = c.chain->'local_correction'->'attempt' OR a.attempt > to_jsonb(r.first_attempt)
            )
            GROUP BY a.id
        ), evidence AS (
            SELECT c.id,
                bool_or(c.chain->>'stop_reason' = 'result_unknown' OR
                    (c.chain->>'phase' = 'submitting' AND c.chain->>'queue_request_id' IS NULL)) AS unknown_result,
                min(c.chain->>'stop_reason') FILTER (WHERE c.chain->>'stop_reason' IN
                    ('content_policy_blocked', 'goal_review_blocked', 'queue_stopped', 'identity_changed',
                     'result_url_unavailable', 'review_blocked')) AS terminal_reason,
                bool_or(c.field = 'video_chain_json' AND jsonb_typeof(cursor.attempt) = 'number'
                    AND (cursor.attempt = c.chain->'local_correction'->'attempt'
                        OR cursor.attempt > to_jsonb(r.first_attempt))
                    AND COALESCE(c.chain->>'phase', 'ready') = 'ready' AND COALESCE(c.chain->>'stop_reason', '') = ''
                    AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id = c.id AND a.field = c.field
                                    AND a.attempt = cursor.attempt)
                ) AS pending_video
            FROM chains c LEFT JOIN rejected r USING (id, field)
            CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(c.chain->'active_index','null'::jsonb),
                                               c.chain->'next_index') AS attempt) cursor
            GROUP BY c.id
        ), progress AS (
            SELECT job.id, LEAST(3, visual.repair_count + COALESCE(spent.rounds, 0)) AS rounds,
                COALESCE(e.pending_video, false) AS pending_video,
                CASE WHEN e.unknown_result OR job.state = 'unknown'
                    OR job.checkpoint->>'submission_unknown' = 'true'
                    OR job.checkpoint->>'failure_reason' = 'result_unknown' THEN 'result_unknown'
                    ELSE COALESCE(e.terminal_reason, NULLIF(job.checkpoint->>'failure_reason', ''),
                        CASE WHEN job.stage = 'review_pending' THEN 'review_pending' ELSE '' END)
                END AS reason,
                (job.state IN ('failed', 'unknown', 'paused') AND
                    job.stage NOT IN ('resume_waiting', 'recovery_waiting', 'recovery_pending') OR
                    job.state IN ('queued', 'running') AND (e.terminal_reason IS NOT NULL OR e.unknown_result))
                    AND job.cancel_requested IS FALSE AND job.cleanup_pending IS FALSE
                    AND COALESCE(job.checkpoint->'paused_by_user', 'false'::jsonb) = 'false'::jsonb
                    AND visual.request_source IS NOT NULL AND jsonb_typeof(visual.snapshot_json->'source') = 'object'
                    AS adopt
            FROM jobs job JOIN visual_jobs visual USING (id)
            LEFT JOIN evidence e USING (id) LEFT JOIN spent USING (id)
            WHERE job.state IN ('queued', 'running', 'failed', 'paused', 'unknown')
              AND jsonb_typeof(job.checkpoint->'generation_id') = 'string' AND job.checkpoint->>'generation_id' <> ''
        )
        UPDATE jobs job SET
            checkpoint = (job.checkpoint - 'source') || jsonb_build_object(
                'correction_rounds', p.rounds, 'pending_video_correction', p.pending_video, 'failure_reason', p.reason
            ) || CASE WHEN p.adopt THEN jsonb_build_object(
                'recovery_stage', job.stage, 'recovery', CASE
                    WHEN p.reason = 'result_unknown' THEN 'reconciling'
                    WHEN p.reason = 'result_download_failed' THEN 'receiving'
                    WHEN p.reason IN ('review_unavailable', 'review_invalid') THEN 'rechecking'
                    ELSE 'correcting' END
            ) ELSE '{}'::jsonb END,
            state = CASE WHEN p.adopt THEN 'paused' ELSE job.state END,
            stage = CASE WHEN p.adopt THEN 'recovery_pending' ELSE job.stage END,
            not_before = CASE WHEN p.adopt THEN CURRENT_TIMESTAMP ELSE job.not_before END,
            finished_at = CASE WHEN p.adopt THEN NULL ELSE job.finished_at END,
            revision = job.revision + 1
        FROM progress p WHERE p.id = job.id
        """)
    op.execute("DROP FUNCTION pg_temp.visual_chain(text)")
    op.execute(
        "UPDATE jobs SET checkpoint = checkpoint - 'source' WHERE kind = 'visual.generate' AND checkpoint ? 'source'"
    )


def downgrade() -> None:
    # 已认领的远端尝试仍属于原任务。还原旧检查点字段时保留所有媒体和供应商句柄。
    op.execute("""
        UPDATE jobs job SET checkpoint = (job.checkpoint - ARRAY[
            'correction_rounds', 'correction_instruction', 'pending_video_correction', 'recovery', 'recovery_stage',
            'recovery_basis', 'recovery_unavailable_models', 'recovery_video_success_id', 'recovery_failures'
        ]) || jsonb_build_object('source', visual.request_source)
        FROM visual_jobs visual WHERE visual.id = job.id AND visual.request_source IS NOT NULL
          AND jsonb_typeof(job.checkpoint) = 'object' AND job.checkpoint ? 'generation_id'
        """)
    op.drop_column("visual_jobs", "request_source")
