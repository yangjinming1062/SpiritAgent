"""将成品标题绑定到发布版本，单独保存上传时指定的标题。"""

import sqlalchemy as sa
from alembic import op

revision = "012"
down_revision = "011"
branch_labels = None
depends_on = None

_INITIAL_UPLOADS = """
    SELECT version.id, version.visual_id, version.user_id, version.number, version.content_hash,
           version.snapshot_json #>> '{source,original_filename}' AS filename,
           job.context_json ->> 'user_notes' AS note
    FROM visual_versions AS version
    JOIN visual_import_jobs AS job ON job.visual_id = version.visual_id AND job.owner_id = version.user_id
    WHERE version.number = 1 AND version.content_hash = job.original_hash
      AND version.snapshot_json #>> '{source,kind}' = 'analysis'
      AND version.snapshot_json #>> '{source,analysis_revision}' IS NULL
    """


def _move_original_notes(*, restore: bool) -> None:
    previous, updated = ("''", "original.note") if restore else ("original.note", "''")
    op.execute(f"""
        WITH initial_uploads AS ({_INITIAL_UPLOADS}), changed_versions AS (
            UPDATE visual_versions AS version SET description = {updated}
            FROM initial_uploads AS original
            WHERE original.id = version.id AND original.note <> '' AND version.description = {previous}
            RETURNING original.id, original.visual_id, original.user_id, original.note
        )
        UPDATE visual_items AS item SET description = {updated}
        FROM changed_versions AS original
        WHERE item.id = original.visual_id AND item.user_id = original.user_id
          AND item.current_version_id = original.id AND item.description = {previous}
        """)
    # 只改与未经分析的原件逐项吻合的呈现副本，保留其他版本的资料。
    for snapshot in ("current_snapshot_json", "loop_snapshot_json", "local_snapshot_json"):
        op.execute(f"""
            WITH initial_uploads AS ({_INITIAL_UPLOADS})
            UPDATE visual_presentations AS state
            SET {snapshot} = jsonb_set(state.{snapshot}, '{{description}}', to_jsonb(({updated})::text), false)
            FROM initial_uploads AS original
            WHERE state.user_id = original.user_id
              AND state.{snapshot} ->> 'id' = original.visual_id::text
              AND state.{snapshot} ->> 'version' = original.number::text
              AND state.{snapshot} ->> 'content_hash' = original.content_hash
              AND original.note <> ''
              AND state.{snapshot} ->> 'description' = {previous}
            """)


def upgrade() -> None:
    op.add_column("visual_items", sa.Column("custom_title", sa.String(160)))
    op.add_column("visual_versions", sa.Column("title", sa.String(160), nullable=False, server_default=""))
    _move_original_notes(restore=False)
    # 旧实现只在首次应用分析时生成标题。后续分析记录无法证明保留的标题来自用户。
    op.execute(f"""
        WITH initial_uploads AS ({_INITIAL_UPLOADS}), applied_import_titles AS (
            SELECT version.id, version.visual_id, version.user_id,
                   job.result_json #>> '{{understanding,title}}' AS title
            FROM visual_import_jobs AS job
            JOIN jobs AS workflow ON workflow.id = job.id AND workflow.user_id = job.owner_id
            JOIN visual_versions AS version ON version.visual_id = job.visual_id
                AND version.user_id = job.owner_id AND version.number = job.expected_version
            WHERE workflow.state = 'succeeded'
              AND job.context_json ->> 'pending_application' IS NULL
              AND version.snapshot_json #>> '{{source,analysis_job_id}}' = job.id::text
              AND version.description = job.result_json #>> '{{understanding,description}}'
              AND NULLIF(job.result_json #>> '{{understanding,title}}', '') IS NOT NULL
        ), saved_custom_titles AS (
            UPDATE visual_items AS item
            SET custom_title = item.title
            FROM initial_uploads AS original
            LEFT JOIN applied_import_titles AS applied
                ON applied.visual_id = original.visual_id AND applied.user_id = original.user_id
            WHERE item.id = original.visual_id AND item.user_id = original.user_id
              AND item.title <> '' AND item.title <> left(original.filename, 160)
              AND (
                  (item.last_version_number = 1 AND item.current_version_id = original.id)
                  OR (
                      item.last_version_number = 2 AND item.current_version_id = applied.id
                      AND item.title <> applied.title
                  )
              )
            RETURNING item.id
        )
        UPDATE visual_versions AS version
        SET title = CASE
            WHEN original.id IS NOT NULL THEN COALESCE(left(original.filename, 160), '')
            WHEN applied.id IS NOT NULL THEN left(applied.title, 160)
            WHEN job.id IS NULL AND version.id = item.current_version_id THEN item.title
            ELSE left(split_part(btrim(version.description), chr(10), 1), 160)
        END
        FROM visual_versions AS candidate
        JOIN visual_items AS item ON item.id = candidate.visual_id AND item.user_id = candidate.user_id
        LEFT JOIN visual_import_jobs AS job ON job.visual_id = item.id AND job.owner_id = item.user_id
        LEFT JOIN initial_uploads AS original ON original.id = candidate.id
        LEFT JOIN applied_import_titles AS applied ON applied.id = candidate.id
        WHERE version.id = candidate.id
        """)
    op.execute("""
        UPDATE jobs
        SET checkpoint = checkpoint - 'visual_description' - 'outfit_description'
        WHERE kind = 'visual.generate' AND checkpoint ?| ARRAY['visual_description', 'outfit_description']
        """)
    op.execute("""
        UPDATE visual_import_jobs
        SET context_json = jsonb_set(
            context_json, '{pending_application}',
            jsonb_set((context_json->'pending_application') - 'title', '{asset,catalog_title}',
                COALESCE(result_json #> '{understanding,title}', to_jsonb(''::text)))
        )
        WHERE jsonb_typeof(context_json->'pending_application') = 'object'
        """)


def downgrade() -> None:
    _move_original_notes(restore=True)
    op.execute("""
        UPDATE jobs
        SET checkpoint = (checkpoint - 'opening_catalog') #- '{candidate,catalog_title}'
        WHERE kind = 'visual.generate' AND checkpoint IS NOT NULL
        """)
    op.execute("""
        UPDATE visual_import_jobs AS job
        SET context_json = jsonb_set(
            job.context_json, '{pending_application}',
            (job.context_json->'pending_application') || jsonb_build_object(
                'title', COALESCE(
                    item.custom_title,
                    CASE WHEN item.title <> '' AND item.title <> COALESCE(
                        left(job.context_json #>> '{pending_application,snapshot,source,original_filename}', 160), ''
                    ) THEN item.title END,
                    job.context_json #>> '{pending_application,asset,catalog_title}',
                    ''
                ),
                'asset', (job.context_json #> '{pending_application,asset}') - 'catalog_title'
            )
        )
        FROM visual_items AS item
        WHERE item.id = job.visual_id AND jsonb_typeof(job.context_json->'pending_application') = 'object'
        """)
    op.execute("""
        UPDATE visual_import_jobs
        SET context_json = context_json #- '{actor_asset,catalog_title}'
        WHERE (context_json -> 'actor_asset') ? 'catalog_title'
        """)
    op.drop_column("visual_versions", "title")
    op.drop_column("visual_items", "custom_title")
