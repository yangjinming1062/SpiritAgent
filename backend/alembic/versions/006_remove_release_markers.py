"""移除登录版本字段和媒体检查点格式标记。"""

import sqlalchemy as sa
from alembic import op

revision = "006"
down_revision = "005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_column("login_records", "client_version")
    op.execute(r"""
        CREATE FUNCTION pg_temp.without_checkpoint_format(document jsonb, format_number integer)
        RETURNS jsonb LANGUAGE plpgsql STRICT AS $$
        DECLARE
            encoded boolean := jsonb_typeof(document) = 'string';
            checkpoint jsonb := document;
            body text;
        BEGIN
            IF encoded THEN
                body := document #>> '{}';
                IF body = '' THEN
                    RETURN document;
                END IF;
                -- JSONB 禁止 U+0000。保留内嵌 JSON 中的 NUL 和 U+0001，重编码后原样还原。
                body := regexp_replace(body, '(?<!\\)((?:\\\\)*)\\u000([01])', '\1\\u0001\2', 'g');
                checkpoint := body::jsonb;
            END IF;
            IF NOT checkpoint ? 'schema_version' THEN
                RETURN document;
            END IF;
            IF checkpoint->'schema_version' IS DISTINCT FROM to_jsonb(format_number) THEN
                RAISE EXCEPTION 'Unexpected checkpoint format for generation %', checkpoint->>'generation_id';
            END IF;
            checkpoint := checkpoint - 'schema_version';
            IF encoded THEN
                body := regexp_replace(checkpoint::text, '(?<!\\)((?:\\\\)*)\\u0001([01])', '\1\\u000\2', 'g');
                RETURN to_jsonb(body);
            END IF;
            RETURN checkpoint;
        END $$
        """)
    op.execute("""
        UPDATE jobs
        SET checkpoint = pg_temp.without_checkpoint_format(checkpoint, 2)
        WHERE kind IN ('media.video', 'appearance.image') AND checkpoint ? 'schema_version'
        """)
    op.execute("""
        UPDATE jobs
        SET checkpoint = jsonb_set(checkpoint, '{chain}', pg_temp.without_checkpoint_format(checkpoint->'chain', 2))
        WHERE kind = 'media.image' AND checkpoint->'chain' ? 'schema_version'
        """)
    op.execute("""
        UPDATE jobs
        SET checkpoint = jsonb_set(
            checkpoint, '{image_chain}', pg_temp.without_checkpoint_format(checkpoint->'image_chain', 2)
        )
        WHERE kind IN ('scene.generate', 'outfit.create') AND checkpoint->'image_chain' ? 'schema_version'
        """)
    op.execute("""
        UPDATE jobs
        SET checkpoint = pg_temp.without_checkpoint_format(checkpoint, 1) || COALESCE((
            SELECT jsonb_object_agg(key, pg_temp.without_checkpoint_format(value, 2))
            FROM jsonb_each(checkpoint)
            WHERE key IN ('image_chain_json', 'video_chain_json', 'reference_alignment_chain_json')
        ), '{}'::jsonb)
        WHERE kind = 'visual.generate'
            AND checkpoint ?| ARRAY['schema_version', 'image_chain_json', 'video_chain_json', 'reference_alignment_chain_json']
        """)
    op.execute("""
        UPDATE life_episode_media
        SET checkpoint = pg_temp.without_checkpoint_format(checkpoint, 2)
        WHERE kind = 'image' AND checkpoint ? 'schema_version'
        """)
    op.execute("""
        UPDATE image_gen_jobs
        SET result_json = jsonb_set(result_json, '{chain}', pg_temp.without_checkpoint_format(result_json->'chain', 2))
        WHERE result_json->'chain' ? 'schema_version'
        """)
    op.execute("""
        UPDATE visual_import_jobs
        SET context_json = jsonb_set(context_json, '{image_chains}', (
            SELECT jsonb_object_agg(key, pg_temp.without_checkpoint_format(value, 2))
            FROM jsonb_each(context_json->'image_chains')
        ))
        WHERE jsonb_typeof(context_json->'image_chains') = 'object'
            AND context_json->'image_chains' <> '{}'::jsonb
        """)
    op.execute("DROP FUNCTION pg_temp.without_checkpoint_format(jsonb, integer)")


def downgrade() -> None:
    # 005 的检查点在标记缺省时使用相同的结构；被删除的客户端版本仅用于诊断。
    op.add_column("login_records", sa.Column("client_version", sa.String(64), server_default="", nullable=False))
    op.alter_column("login_records", "client_version", server_default=None)
