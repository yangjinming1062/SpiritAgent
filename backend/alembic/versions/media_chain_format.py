"""将持久化媒体尝试链统一为配置顺序，保留已受理作业的尝试编号。"""

from alembic import op

revision: str = "0002"
down_revision: str = "0001"
branch_labels: tuple[str, ...] | None = None
depends_on: str | None = None


def _rewrite(table: str, column: str, expression: str, condition: str) -> None:
    op.execute(
        f"UPDATE {table} SET {column} = {expression} WHERE {condition} AND {column} IS DISTINCT FROM {expression}"
    )


def upgrade() -> None:
    op.execute(r"""
        CREATE FUNCTION pg_temp.media_chain_v2(document jsonb) RETURNS jsonb
        LANGUAGE plpgsql IMMUTABLE STRICT AS $$
        DECLARE
            encoded boolean := jsonb_typeof(document) = 'string';
            body text;
            escaped_nul boolean := false;
            chain jsonb := document;
            providers jsonb;
            attempt jsonb;
            idx integer;
        BEGIN
            IF encoded THEN
                body := document #>> '{}';
                IF body = '' THEN RETURN document; END IF;
                -- 内嵌 JSON 可含 U+0000，而 jsonb 不可。以 U+0001 加原数字暂存两种控制符，
                -- 跳过字面反斜杠对。保留原编码的 v2 直接返回，只有旧链需要重新序列化。
                escaped_nul := strpos(body, '\u0000') > 0;
                IF escaped_nul THEN
                    body := regexp_replace(body, '(?<!\\)((?:\\\\)*)\\u000([01])', '\1\\u0001\2', 'g');
                END IF;
                chain := body::jsonb;
            END IF;
            IF jsonb_typeof(chain) <> 'object'
               OR coalesce(chain->'schema_version', '1'::jsonb) <> '1'::jsonb
               OR (NOT chain ? 'schema_version' AND jsonb_typeof(chain->'local_correction') IS DISTINCT FROM 'object') THEN
                RETURN document;
            END IF;
            IF jsonb_typeof(chain->'local_correction') = 'object' THEN
                providers := chain->'providers';
                attempt := chain#>'{local_correction,attempt}';
                IF jsonb_typeof(attempt) IS DISTINCT FROM 'number' OR attempt::text !~ '^[1-9][0-9]*$'
                   OR jsonb_typeof(providers) IS DISTINCT FROM 'array' THEN
                    RAISE EXCEPTION 'Invalid media correction attempt for generation %', chain->>'generation_id';
                END IF;
                idx := attempt::text::integer;
                IF idx >= jsonb_array_length(providers) OR providers->idx <> providers->(idx - 1) THEN
                    RAISE EXCEPTION 'Invalid media correction provider for generation %', chain->>'generation_id';
                END IF;
                chain := jsonb_set(chain, '{providers}', providers - idx);
            END IF;
            chain := jsonb_set(chain, '{schema_version}', '2');
            IF NOT encoded THEN RETURN chain; END IF;
            body := chain::text;
            IF escaped_nul THEN
                body := regexp_replace(body, '(?<!\\)((?:\\\\)*)\\u0001([01])', '\1\\u000\2', 'g');
            END IF;
            RETURN to_jsonb(body);
        END $$""")
    _rewrite(
        "jobs",
        "checkpoint",
        "pg_temp.media_chain_v2(checkpoint)",
        "kind IN ('media.video','appearance.image') AND checkpoint IS NOT NULL",
    )
    _rewrite(
        "life_episode_media",
        "checkpoint",
        "pg_temp.media_chain_v2(checkpoint)",
        "kind = 'image' AND checkpoint <> '{}'::jsonb",
    )
    for table, column, key, condition in (
        ("jobs", "checkpoint", "chain", "kind = 'media.image'"),
        ("jobs", "checkpoint", "image_chain", "kind IN ('scene.generate','outfit.create')"),
        (
            "image_gen_jobs",
            "result_json",
            "chain",
            "result_json->'chain' ? 'schema_version' OR jsonb_typeof(result_json#>'{chain,local_correction}') = 'object'",
        ),
        ("jobs", "checkpoint", "image_chain_json", "kind = 'visual.generate'"),
        ("jobs", "checkpoint", "video_chain_json", "kind = 'visual.generate'"),
        ("jobs", "checkpoint", "reference_alignment_chain_json", "kind = 'visual.generate'"),
    ):
        _rewrite(
            table,
            column,
            f"jsonb_set({column}, '{{{key}}}', pg_temp.media_chain_v2({column}->'{key}'))",
            f"({condition}) AND {column}->'{key}' IS NOT NULL AND {column}->'{key}' <> 'null'::jsonb",
        )
    _rewrite(
        "visual_import_jobs",
        "context_json",
        """jsonb_set(context_json, '{image_chains}', (
            SELECT jsonb_object_agg(key, pg_temp.media_chain_v2(value)) FROM jsonb_each(context_json->'image_chains')
        ))""",
        "jsonb_typeof(context_json->'image_chains') = 'object' AND context_json->'image_chains' <> '{}'::jsonb",
    )
    op.execute("DROP FUNCTION pg_temp.media_chain_v2(jsonb)")


def downgrade() -> None:
    # 0001 对应的已部署应用可以直接读取版本 2，回退修订无需改写正在执行的任务。
    pass
